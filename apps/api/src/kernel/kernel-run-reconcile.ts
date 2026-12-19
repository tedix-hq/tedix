/** Scheduled run reconciliation sweep. */
import { kernelErrorMessage } from "./kernel-execution";
import type { BaseContext } from "../rpc/context";
import type { KernelTurnWorkInput } from "../rpc/routers/kernel/turn-work-contracts";
import { resolveApprovalTtlHours } from "@tedix/api-contract/utils/kernel-write-approval";
import {
	type LedgerApprovalRow,
	type LedgerRunRow,
	MAX_RECONCILIATION_SCAN_RUNS,
	NON_TERMINAL_KERNEL_RUN_STATUSES,
	planRunReconciliation,
} from "./progress-ledger";
import { isCapacityDeferredDelegation } from "./delegation-deferral";
import { loadKernelStaleSubmissionReconcile } from "./kernel-lazy";
import {
	applyLedgerAction,
	reconcileStaleDelegationParents,
	reconcileUnrelayedDelegations,
} from "./kernel-ledger-actions";

export interface RunReconcileHost {
	turnContext(): Promise<BaseContext>;
	schedule(
		delay: number,
		callback: "runPlannerStep",
		payload: KernelTurnWorkInput,
	): Promise<unknown>;
	ensureReconciliationSchedule(organizationId: string): Promise<void>;
}

interface RunReconcileScheduleHost {
	listSchedules(): Promise<{ callback: string; time: number }[]>;
	schedule(
		delay: number,
		callback: "reconcileRuns",
		payload: { organizationId: string },
	): Promise<unknown>;
}

/** Delay before a post-turn reconciliation sweep fires. */
const RECONCILE_SWEEP_DELAY_SECONDS = 5 * 60;

/**
 * Schedule one `reconcileRuns` sweep unless one is already pending.
 * If scheduling fails, the next turn tries again.
 */
export async function ensureReconciliationSchedule(
	host: RunReconcileScheduleHost,
	organizationId: string,
): Promise<void> {
	try {
		// `schedule.time` is epoch seconds. A delayed schedule's row is only deleted after its callback completes (agents SDK
		// alarm loop), so the sweep currently executing is still listed — filter to future fire times or the self re-arm
		// inside `reconcileRuns` would always no-op.
		const nowSeconds = Math.floor(Date.now() / 1000);
		const pending = (await host.listSchedules()).some(
			(schedule) =>
				schedule.callback === "reconcileRuns" && schedule.time > nowSeconds,
		);
		if (pending) return;
		await host.schedule(RECONCILE_SWEEP_DELAY_SECONDS, "reconcileRuns", {
			organizationId,
		});
	} catch (error) {
		console.warn(
			"[kernel] reconciliation scheduling failed",
			kernelErrorMessage(error),
		);
	}
}

/**
 * Scheduled progress-ledger sweep (see progress-ledger.ts for the decision table). Public because the agents-SDK
 * schedule callback is looked up by method name. Steps: load the org's non-terminal runs (all conversations,
 * oldest-updated first so the longest-stuck rows are inside the scan cap), load the gating approval rows read-only,
 * plan deterministically, apply each action with a status-guarded conditional update. Re-schedules itself only while
 * non-terminal runs remain. Fail-soft throughout: a sweep failure logs and waits for the next turn's
 * `afterTurnMaintenance` to re-arm.
 */
export async function reconcileRuns(
	host: RunReconcileHost,
	payload: { organizationId: string },
): Promise<void> {
	const organizationId = payload?.organizationId;
	if (!organizationId) return;
	const context = await host.turnContext();
	try {
		const rows = await (
			await import("@tedix/db/queries/kernel-do-storage")
		).listKernelRunsByStatus(context.db, {
			organizationId,
			statuses: [...NON_TERMINAL_KERNEL_RUN_STATUSES],
			limit: MAX_RECONCILIATION_SCAN_RUNS,
		});
		// Stale-submission safety net — runs before the quiet-org early return, because an already-terminal run is not in the
		// non-terminal scan above, so a submission left 'running' by a missed (fail-soft) settle would otherwise never be
		// caught.
		await (
			await loadKernelStaleSubmissionReconcile()
		).reconcileStaleSubmissions(host, context, organizationId);
		if (rows.length === 0) return; // org is quiet — let the alarm lapse
		// Capacity-deferred delegations start here once their target has a
		// free slot; they stay non-terminal, so this sweep keeps re-arming.
		if (rows.some(isCapacityDeferredDelegation)) {
			try {
				await (
					await import("../rpc/routers/kernel-runtime/delegation-capacity-release")
				).releaseCapacityDeferredDelegations(context, organizationId, rows);
			} catch (error) {
				console.warn(
					"[kernel] capacity-deferred release failed",
					kernelErrorMessage(error),
				);
			}
		}

		const ledgerRuns: LedgerRunRow[] = rows.map((row) => ({
			id: row.id,
			conversationId: row.conversationId,
			status: row.status,
			createdAt: row.createdAt ?? null,
			updatedAt: row.updatedAt ?? null,
			childRunId: row.childRunId ?? null,
			delegatedTediId: row.delegatedTediId ?? null,
			metadata: row.metadata ?? null,
		}));

		// Read-only approval lookups for requires_approval rows (the same helper the approval workflow + tedi-approvals
		// router use). A failed lookup just omits the row — the planner treats that as "cannot prove expiry" and takes no
		// action.
		const approvalIds = new Set<string>();
		for (const run of ledgerRuns) {
			if (run.status !== "requires_approval") continue;
			const id = run.metadata?.approvalRequestId;
			if (typeof id === "string" && id.length > 0) approvalIds.add(id);
		}
		const approvals = new Map<string, LedgerApprovalRow>();
		for (const id of approvalIds) {
			try {
				const row = await (
					await import("@tedix/db/queries/approval-reads")
				).getApprovalRequestById(context.db, id);
				if (row) {
					approvals.set(id, {
						id: row.id,
						status: row.status,
						expiresAt: row.expiresAt ?? null,
					});
				}
			} catch (error) {
				console.warn(
					"[kernel] reconciliation approval lookup failed",
					id,
					kernelErrorMessage(error),
				);
			}
		}

		// Held Home delegations carry no approval row; their review window is the
		// organization's approval TTL (policy pack `approvalTtlHours`).
		const approvalTtlHours = ledgerRuns.some(
			(run) =>
				run.status === "requires_approval" &&
				run.metadata?.homeDelegation !== undefined &&
				run.metadata?.homeDelegation !== null,
		)
			? resolveApprovalTtlHours(
					await (
						await import("../rpc/routers/kernel-runtime/governance-policy")
					).readOrgGovernancePolicy(context, organizationId),
				)
			: undefined;
		const actions = planRunReconciliation({
			runs: ledgerRuns,
			approvals,
			now: Date.now(),
			approvalTtlHours,
		});
		let appliedCount = 0;
		for (const action of actions) {
			const applied = await applyLedgerAction(
				host,
				context,
				organizationId,
				action,
			);
			if (applied) {
				appliedCount += 1;
			}
		}

		// Delegation-parent backstop: terminalize a parent whose child run has provably failed/canceled but whom the
		// fail-soft event-driven reconcileChildStatus left non-terminal (planRunReconciliation skips delegation parents).
		// Runs on the same loaded rows.
		await reconcileStaleDelegationParents(host, context, organizationId, rows);

		// Success backstop: re-drive the inbox-wake success relay for any delegation parent whose completed child was missed
		// by a dropped wake alarm. reconcileStaleDelegationParents above only propagates failure; this makes the parent←child
		// relay eventually-exactly-once: a dropped one-shot wake self-heals here instead of stranding a completed child with
		// no Home follow-up.
		await reconcileUnrelayedDelegations(host, context, organizationId, rows);

		// Conservative re-arm: anything still (or possibly still) non-terminal gets another sweep — a guard-skipped action
		// means the run changed under us, and a full scan window means there may be more rows.
		if (rows.length - appliedCount > 0) {
			await host.ensureReconciliationSchedule(organizationId);
		}
	} catch (error) {
		console.warn(
			"[kernel] reconciliation sweep failed",
			kernelErrorMessage(error),
		);
	}
}
