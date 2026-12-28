/** Kernel DO activation, watchdog, route redrive and reconciliation. */
import { errorMessage } from "@tedix/worker-kit/error-message";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { KernelTurnWorkInput } from "../rpc/routers/kernel/turn-work-contracts";
import { recoverPendingInboxWake } from "./inbox-wake-recovery";
import type { KernelDO } from "./kernel-do";
import { withStore } from "./kernel-execution";
import { loadRuntimeSubmissionBridge } from "./kernel-lazy";
import {
	ensureReconciliationSchedule,
	reconcileRuns,
} from "./kernel-run-reconcile";
import { savedRedriveInput } from "./redrive-input";

const KERNEL_TURN_STUCK_DETAIL =
	"Home could not continue this turn before the timeout. Your message is saved; please try again shortly.";

export const kernelRecovery = {
	/**
	 * Re-arm persisted child-completion delivery on cold activation. The child
	 * writes the wake queue before notifying this DO, so activation can recover a
	 * missed alarm without waiting for the reconciliation sweep.
	 */
	async onStart(this: KernelDO): Promise<void> {
		const { storage, id } = this["ctx"];
		return withStore(this["env"], this["ctx"], async () => {
			void this["turnContextModule"]().catch(() => {});
			// Remove rows left by the retired Agent Memory hand-off in batches.
			try {
				while (true) {
					const entries = await storage.list({
						prefix: "relevance-recall:",
						limit: 128,
					});
					if (entries.size === 0) break;
					await storage.delete([...entries.keys()]);
				}
			} catch (error) {
				console.warn(
					"[kernel] legacy relevance recall cleanup failed",
					errorMessage(error),
				);
			}
			const organizationId = this.state.organizationId ?? id.name ?? null;
			if (!organizationId) return;
			try {
				const context = await this["turnContext"]();
				await recoverPendingInboxWake({
					delayMs: this["inboxWakeDelayMs"](),
					hasPendingWake: async () =>
						(
							await import("@tedix/db/queries/kernel-do-storage")
						).hasPendingKernelWake(context.db, organizationId),
					ensureAlarm: (targetMs) => this["ensureStorageAlarm"](targetMs),
				});
			} catch (error) {
				console.warn(
					"[inboxWake] cold-start recovery failed",
					errorMessage(error),
				);
			}
		});
	},

	/**
	 * Durable alarm callback for turns stranded past the watchdog interval.
	 * The status guard leaves settled runs and parked approvals alone.
	 */
	async failStuckTurn(
		this: KernelDO,
		payload: {
			runId?: string;
			organizationId?: string;
			conversationId?: string;
		},
	): Promise<void> {
		return withStore(this["env"], this["ctx"], async () => {
			const runId = payload?.runId;
			const organizationId = payload?.organizationId;
			if (!runId || !organizationId) return;
			const context = await this["turnContext"]();
			try {
				const submissionBridge = await loadRuntimeSubmissionBridge();
				const now = new Date().toISOString();
				const updated = await (
					await import("@tedix/db/queries/kernel-do-storage")
				).failActiveKernelRun(context.db, {
					id: runId,
					organizationId,
					progressDetail: KERNEL_TURN_STUCK_DETAIL,
					now,
				});
				if (!updated) return;
				this["runSteering"].release(runId);
				await submissionBridge.settleKernelSubmission(context.db, {
					runId,
					organizationId,
					conversationId: payload?.conversationId ?? "",
					outcome: "failed",
					error: KERNEL_TURN_STUCK_DETAIL,
				});
				console.warn(
					`[kernel] stall-watchdog failed a stuck turn run=${runId}`,
				);
			} catch (error) {
				console.warn(
					"[kernel] failStuckTurn error",
					runId,
					errorMessage(error),
				);
			}
		});
	},

	/** A durable, once-only retry of the original saved turn, with no new ingress. */
	async scheduleRouteRedrive(
		this: KernelDO,
		input: KernelTurnWorkInput,
	): Promise<void> {
		return withStore(this["env"], this["ctx"], async () => {
			await this.schedule(20, "redriveRoute", input);
		});
	},

	async redriveRoute(
		this: KernelDO,
		input: Pick<
			KernelTurnWorkInput,
			"runId" | "organizationId" | "conversationId"
		>,
	): Promise<boolean> {
		return withStore(this["env"], this["ctx"], async () => {
			const context = await this["turnContext"]();
			const { getKernelRuntimeRun } =
				await import("@tedix/db/queries/kernel-run-reads");
			const { transitionKernelRuntimeRunStatus } =
				await import("@tedix/db/queries/kernel-run-updates");
			const run = await getKernelRuntimeRun(context.db, {
				id: input.runId,
				organizationId: input.organizationId,
			});
			const metadata = run?.metadata as Record<string, unknown> | undefined;
			if (
				!run ||
				run.conversationId !== input.conversationId ||
				run.status !== "queued" ||
				!metadata?.routeRetryAt ||
				(typeof metadata.routeRetryCount === "number" &&
					metadata.routeRetryCount >= 1) ||
				run.childRunId ||
				run.delegatedTediId ||
				metadata.abortRequestedAt
			)
				return false;
			const saved = savedRedriveInput(metadata.redriveInput);
			if (
				!saved ||
				saved.runId !== run.id ||
				saved.organizationId !== run.organizationId ||
				saved.conversationId !== run.conversationId
			)
				return false;
			const retryAt = Date.parse(String(metadata.routeRetryAt));
			if (!Number.isFinite(retryAt)) return false;
			if (Date.now() < retryAt) {
				await this.schedule(new Date(retryAt), "redriveRoute", input);
				return true;
			}
			const nextMetadata = {
				...metadata,
				routeRetryCount: 1,
				routeRetryAt: null,
				redriveCount:
					(typeof metadata.redriveCount === "number"
						? metadata.redriveCount
						: 0) + 1,
			};
			const claimed = await transitionKernelRuntimeRunStatus(context.db, {
				id: input.runId,
				organizationId: input.organizationId,
				fromStatus: "queued",
				patch: {
					status: "running",
					completedAt: null,
					updatedAt: new Date().toISOString(),
					metadata: nextMetadata,
				},
			});
			if (!claimed) return false;
			await this.runPlannerStep({
				...saved,
				runRowMetadata: nextMetadata,
				assistantMessageId: `${saved.assistantMessageId}:route-redrive`,
			});
			return true;
		});
	},

	/** Ensure detached turns retain a fail-soft reconciliation wake. */
	async afterTurnMaintenance(
		this: KernelDO,
		organizationId: string,
	): Promise<void> {
		try {
			await this["ensureReconciliationSchedule"](organizationId);
		} catch (error) {
			// Preserve the waitUntil contract if scheduling fails.
			console.warn({
				component: "kernel",
				event: "after_turn_maintenance_failed",
				organizationId,
				exception: safeExceptionTopology(error),
			});
		}
	},

	async ensureReconciliationSchedule(
		this: KernelDO,
		organizationId: string,
	): Promise<void> {
		return ensureReconciliationSchedule(
			{
				listSchedules: () => this.listSchedules(),
				schedule: (delay, callback, payload) =>
					this.schedule(delay, callback, payload),
			},
			organizationId,
		);
	},

	/** Debounce repository hints without delaying them behind the recovery tick. */
	async ensureRequestReconciliation(
		this: KernelDO,
		payload: { organizationId: string },
	): Promise<void> {
		return withStore(this["env"], this["ctx"], async () => {
			const now = Math.floor(Date.now() / 1000);
			if (
				(await this.listSchedules()).some(
					(schedule) =>
						schedule.callback === "reconcileRequests" &&
						schedule.time > now &&
						schedule.time <= now + 1,
				)
			)
				return;
			await this.schedule(1, "reconcileRequests", payload);
		});
	},

	/** Existing maintenance invokes this independently of turn and execution settlement. */
	async reconcileRequests(
		this: KernelDO,
		payload: { organizationId: string; deadline?: number },
	): Promise<number> {
		const env = this["env"];
		const ctx = this["ctx"];
		return withStore(env, ctx, async () => {
			const { reconcileDueHomeKernelRequests } =
				await import("./request-reconcile-due");
			const { withD1Ledger } = await import("@tedix/db/d1-ledger");
			const { withSavedSealedLogPartitions } =
				await import("./sealed-log-partitions");
			// The caller's ledger does not cross the Durable Object RPC boundary.
			return withSavedSealedLogPartitions(env, ctx.storage.kv, () =>
				withD1Ledger(
					"kernel-request-reconcile",
					async () =>
						reconcileDueHomeKernelRequests(
							await this["turnContext"](),
							payload.organizationId,
							payload.deadline,
						),
					{
						alwaysLog: true,
						analytics: {
							sink: env.D1_REQUESTS,
							worker: "tedix-api",
							organizationId: payload.organizationId,
						},
					},
				),
			);
		});
	},

	/** Scheduled callback; reconciliation retains the same durable schedule name. */
	async reconcileRuns(
		this: KernelDO,
		payload: { organizationId: string },
	): Promise<void> {
		return withStore(this["env"], this["ctx"], async () => {
			return reconcileRuns(
				{
					turnContext: () => this["turnContext"](),
					schedule: (delay, callback, input) =>
						this.schedule(delay, callback, input),
					ensureReconciliationSchedule: (id) =>
						this["ensureReconciliationSchedule"](id),
				},
				payload,
			);
		});
	},
};
