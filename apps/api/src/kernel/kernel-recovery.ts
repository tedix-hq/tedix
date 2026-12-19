/** Kernel DO recovery methods: route redrive and reconciliation scheduling. */
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { KernelTurnWorkInput } from "../rpc/routers/kernel/turn-work-contracts";
import type { KernelDO } from "./kernel-do";
import { withStore } from "./kernel-execution";
import {
	ensureReconciliationSchedule,
	reconcileRuns,
} from "./kernel-run-reconcile";

export const kernelRecovery = {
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
			const saved = metadata.redriveInput as KernelTurnWorkInput | undefined;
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
