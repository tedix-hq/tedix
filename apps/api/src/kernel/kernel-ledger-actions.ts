/** Status-guarded ledger actions and delegation-parent backstops. */
import { kernelErrorMessage } from "./kernel-execution";
import type { BaseContext } from "../rpc/context";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import {
	loadRuntimeSubmissionBridge,
	loadKernelHomePlan,
	loadKernelRunReads,
} from "./kernel-lazy";
import {
	KERNEL_RECONCILIATION_METADATA_KEY,
	type LedgerAction,
} from "./progress-ledger";
import type { RunReconcileHost } from "./kernel-run-reconcile";

/** Matches `KERNEL_RUNTIME_BACKEND` in kernel-runtime.ts. */
const KERNEL_RUNTIME_BACKEND = "custom";

/**
 * Delegation-parent reconcile backstop (run-level analog of reconcileStaleSubmissions). planRunReconciliation
 * deliberately skips delegation parents — they belong to the event-driven reconcileChildStatus — but that propagation
 * is fail-soft and can miss, stranding a parent non-terminal forever after its child died (a Home turn stuck "running"
 * on a failed delegation). This re-reads each non-terminal delegation parent's child outcome
 * (readTerminalChildOutcomesForParents resolves the container child-run id mapping) and, only when the child provably
 * failed/canceled, terminalizes the parent to match via the same status-guarded applyLedgerAction (which also settles
 * the parent submission and emits run.*). A child that completed or is still live is left untouched, so a live (merely
 * slow) delegation is never killed. Fail-soft.
 */
export async function reconcileStaleDelegationParents(
	host: RunReconcileHost,
	context: BaseContext,
	organizationId: string,
	rows: KernelRuntimeRun[],
): Promise<void> {
	try {
		const parents = rows.filter((row) => row.childRunId && row.delegatedTediId);
		if (parents.length === 0) return;
		const childOutcomes = await (
			await loadKernelHomePlan()
		).readTerminalChildOutcomesForParents(context, parents);
		if (childOutcomes.size === 0) return;
		for (const parent of parents) {
			const outcome = childOutcomes.get(parent.id);
			if (!outcome) continue; // child completed / still live → leave
			await applyLedgerAction(host, context, organizationId, {
				kind: "propagate_child_failure",
				runId: parent.id,
				conversationId: parent.conversationId,
				expectedStatus: parent.status as
					| "queued"
					| "running"
					| "requires_approval",
				patchStatus: outcome,
				eventKind: outcome === "failed" ? "run.failed" : "run.canceled",
				progressLabel:
					outcome === "failed" ? "Delegation failed" : "Delegation canceled",
				reason: `delegated child run ${outcome}`,
				operatorMessage: `The delegated run this turn was waiting on ${outcome}, so the kernel closed this run to match — nothing further will execute. Re-send the request to retry.`,
				approvalRequestId: null,
			});
		}
	} catch (error) {
		console.warn(
			"[kernel] delegation-parent reconcile failed",
			kernelErrorMessage(error),
		);
	}
}

/**
 * Success backstop for the parent←child relay. The inbox-wake alarm (`reconcileInboxWakeRuns`) is the fast path that
 * relays a completed child's result back to its Home conversation via `recordHomeDelegationCompletionMessage` (the
 * single authoritative disposition writer). That wake is a one-shot push; if it drops (alarm-context teardown — the
 * documented alarm-drop class) the completed child is stranded with no Home follow-up, while
 * `reconcileStaleDelegationParents` only handles failure. This re-drives the same authoritative relay for every
 * non-terminal delegation parent, so a dropped success-wake self-heals on the next sweep — converting a best-effort
 * push into eventually-exactly-once. Idempotent: already-terminal parents and already-relayed children are no-ops
 * (`reconcileInboxWakeRuns` excludes rows terminal before the call, and the completion message dedups on
 * `asyncCompletionAssistantMessageId`). No new writer, no new table.
 */
export async function reconcileUnrelayedDelegations(
	host: RunReconcileHost,
	context: BaseContext,
	organizationId: string,
	rows: KernelRuntimeRun[],
): Promise<void> {
	try {
		const terminal = new Set(["completed", "failed", "canceled"]);
		const childRunIds = rows
			.filter(
				(row) =>
					Boolean(row.childRunId) &&
					Boolean(row.delegatedTediId) &&
					!terminal.has(row.status),
			)
			.map((row) => row.childRunId as string);
		if (childRunIds.length === 0) return;
		await (
			await loadKernelRunReads()
		).reconcileInboxWakeRuns(context, {
			organizationId,
			childRunIds,
		});
	} catch (error) {
		console.warn(
			"[kernel] unrelayed-delegation reconcile failed",
			kernelErrorMessage(error),
		);
	}
}

/**
 * Apply one ledger action with the same status-guarded conditional-update pattern as the turn-work completion patch
 * (`WHERE id = ? AND status = expected`): a concurrent legitimate transition (operator cancel, approval resolution,
 * turn completion) wins and the action becomes a no-op. On a successful patch, writes the matching
 * `run.failed`/`run.canceled` transcript event via the same drizzle insert pattern kernel-runtime's (non-exported)
 * `insertKernelRuntimeEvent` uses — deterministic id + `onConflictDoNothing`, so a retried sweep can never duplicate
 * it. The event is advisory: the run patch (with its `kernelReconciliation` idempotency marker) is the durable source
 * of truth.
 */
export async function applyLedgerAction(
	host: RunReconcileHost,
	context: BaseContext,
	organizationId: string,
	action: LedgerAction,
): Promise<boolean> {
	try {
		const submissionBridge = await loadRuntimeSubmissionBridge();
		const existing = await (
			await import("@tedix/db/queries/kernel-do-storage")
		).getKernelRunForRecovery(context.db, {
			id: action.runId,
			organizationId,
		});
		if (!existing || existing.status !== action.expectedStatus) return false;
		const now = new Date().toISOString();
		const patched = await (
			await import("@tedix/db/queries/kernel-do-storage")
		).transitionKernelRunForRecovery(context.db, {
			id: action.runId,
			organizationId,
			expectedStatus: action.expectedStatus,
			patch: {
				status: action.patchStatus,
				progressLabel: action.progressLabel,
				progressDetail: action.reason,
				completedAt: now,
				updatedAt: now,
				metadata: {
					...existing.metadata,
					[KERNEL_RECONCILIATION_METADATA_KEY]: {
						action: action.kind,
						reason: action.reason,
						at: now,
					},
				},
			},
		});
		if (!patched) return false;

		// Durable submission ledger: settle the submission for a reconciled (terminalized) run, exactly-once.
		const reconcileOutcome =
			submissionBridge.kernelRunStatusToSubmissionOutcome(action.patchStatus);
		if (reconcileOutcome) {
			await submissionBridge.settleKernelSubmission(context.db, {
				runId: action.runId,
				organizationId,
				conversationId: action.conversationId,
				outcome: reconcileOutcome,
				error: action.reason,
			});
		}

		try {
			await (
				await import("@tedix/db/queries/kernel-runtime-events/writes")
			).insertKernelRuntimeEventIfAbsent(context.db, {
				// Deterministic id (insertKernelRuntimeEvent's shape with a fixed
				// "reconciliation" discriminator): one event per reconciled run.
				id: [
					"home",
					organizationId,
					"event",
					action.eventKind,
					action.conversationId,
					action.runId,
					"reconciliation",
				].join(":"),
				organizationId,
				kind: action.eventKind,
				conversationId: action.conversationId,
				runId: action.runId,
				payload: {
					status: action.patchStatus,
					error: action.reason,
					message: action.operatorMessage,
					...(action.approvalRequestId
						? { approvalRequestId: action.approvalRequestId }
						: {}),
				},
				runtimeBackend: KERNEL_RUNTIME_BACKEND,
				runtimeExternalId: action.runId,
				runtimeMetadata: {
					source: "kernel.reconcileRuns",
					reconciliation: { action: action.kind, at: now },
				},
				createdAt: now,
			});
		} catch (error) {
			console.warn(
				"[kernel] reconciliation event insert failed",
				action.runId,
				kernelErrorMessage(error),
			);
		}
		console.warn(
			"[kernel] reconciled run",
			action.runId,
			action.kind,
			action.reason,
		);
		return true;
	} catch (error) {
		console.warn(
			"[kernel] reconciliation action failed",
			action.runId,
			kernelErrorMessage(error),
		);
		return false;
	}
}
