/** Authoritative terminal reconciliation for tracked ChatTurnWorkflow runs. */

import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { ownProviderFailedText } from "@tedix/api-contract/schemas/model-fallback";
import { scrubText } from "@tedix/context-core/trace-safety";
import { isDurableObjectTurnResetError } from "./durable-object-recovery";

export const WORKFLOW_TERMINAL_RECONCILE_DELAY_SECONDS = 30;
export const WORKFLOW_TERMINAL_RECONCILE_MAX_POLLS = 20;

/** Concurrent watchdog and lease observations share one native reconciliation. */
export async function reconcileWorkflowOnce(
	pending: Map<string, Promise<boolean>>,
	workflowInstanceId: string,
	reconcile: () => Promise<boolean>,
): Promise<boolean> {
	const existing = pending.get(workflowInstanceId);
	if (existing) return existing;
	const operation = reconcile();
	pending.set(workflowInstanceId, operation);
	try {
		return await operation;
	} finally {
		if (pending.get(workflowInstanceId) === operation)
			pending.delete(workflowInstanceId);
	}
}

/**
 * Delay before poll `attempt`. Polls start every 30 s, then slow to 60 s and
 * 120 s, so the 20 polls watch a turn for about 29 minutes. Healthy turns can
 * run longer than 10 minutes and must still be watched when they finish.
 */
export function workflowTerminalReconcileDelaySeconds(attempt: number): number {
	return (
		WORKFLOW_TERMINAL_RECONCILE_DELAY_SECONDS *
		Math.min(2 ** Math.floor(Math.max(0, attempt) / 5), 4)
	);
}

/** Arms the bounded native-status safety net after a workflow starts. */
export async function armWorkflowTerminalReconciliation(
	workflowInstanceId: string,
	schedule: (
		delay: number,
		method: "reconcileChatWorkflowTerminal",
		input: { workflowInstanceId: string; attempt: number },
		options: { idempotent: boolean; retry: { maxAttempts: number } },
	) => Promise<unknown>,
): Promise<void> {
	try {
		await schedule(
			WORKFLOW_TERMINAL_RECONCILE_DELAY_SECONDS,
			"reconcileChatWorkflowTerminal",
			{ workflowInstanceId, attempt: 0 },
			{ idempotent: true, retry: { maxAttempts: 3 } },
		);
	} catch (error) {
		if (isDurableObjectTurnResetError(error)) throw error;
		console.warn(
			`[isolate.workflow] terminal reconciliation arm failed id=${workflowInstanceId}`,
			{ exception: exceptionTopology(error) },
		);
	}
}

/**
 * Bounded ceiling on transient-reset RE-DRIVES of one native instance (fix (b)
 * DEPLOY-WINDOW DO RESETS). A deploy/OOM/storage-reset that retires the DO
 * mid-step is a transient runtime loss, not a turn failure, so the reconciler
 * restarts the instance instead of sealing `lastSuccess:false`. Bounded so a
 * genuinely poisoned run (one that resets every attempt) still terminalizes
 * rather than re-driving forever. A deploy window is seconds; three re-drives
 * over the reconcile poll cadence comfortably rides one out.
 */
export const WORKFLOW_TERMINAL_MAX_REDRIVES = 3;

/**
 * How long a pending retry owns its run against the platform orphan sweep.
 * Covers the native step retry backoff plus the full terminal-reconcile poll
 * window (about 29 minutes); a run that is still silent afterwards is swept.
 */
export const WORKFLOW_RETRY_OWNERSHIP_MS = 30 * 60_000;

/**
 * `step.retry` payload that tells the orphan sweep this runtime still owns the
 * run: a transient loss (isolate memory reset, platform Workflows error) left
 * it silent, and a retry is about to rerun it.
 */
export function workflowRetryOwnershipPayload(input: {
	operation: "workflow_attempt_retry" | "workflow_redrive";
	redriveCount: number;
	error: string;
	now: number;
}): Record<string, unknown> {
	const error = input.error.replace(/\s+/g, " ").trim();
	return {
		operation: input.operation,
		redriveCount: input.redriveCount,
		error: error.length > 300 ? `${error.slice(0, 297)}...` : error,
		retryOwnedUntil: new Date(
			input.now + WORKFLOW_RETRY_OWNERSHIP_MS,
		).toISOString(),
	};
}

export type WorkflowTerminalDecision =
	| { action: "complete" }
	| { action: "fail" }
	| { action: "redrive" }
	| { action: "defer" };

/**
 * Agents SDK's onWorkflowError callback is attempt-scoped: it can run while
 * Cloudflare is retrying the native Workflow instance. Only native terminal
 * status is allowed to settle Tedix's run, cron, and fan-out ledgers.
 *
 * A native `errored`/`terminated` settlement normally seals failure — EXCEPT
 * when the terminal error is a transient runtime loss (deploy-window DO reset,
 * isolate OOM, storage reset: `opts.errorIsTransientReset`) and the instance has
 * re-drives left (`opts.redrivesRemaining`). Those re-drive the idempotent
 * workflow on a fresh isolate rather than darking the cron. The transient
 * classification + the remaining-budget check are supplied by the caller (which
 * owns the error text and the persisted re-drive counter) so this stays pure.
 */
export function decideWorkflowTerminalReconciliation(
	status?: string,
	opts?: { errorIsTransientReset?: boolean; redrivesRemaining?: boolean },
): WorkflowTerminalDecision {
	if (status === "complete") return { action: "complete" };
	if (status === "errored" || status === "terminated") {
		if (opts?.errorIsTransientReset && opts?.redrivesRemaining) {
			return { action: "redrive" };
		}
		return { action: "fail" };
	}
	return { action: "defer" };
}

/**
 * Operator-visible text for a turn that ended without producing a reply.
 *
 * A turn that dies after admission writes `run.failed` to the ledger, which the
 * kernel sees — but the CONVERSATION got nothing, so an operator reading it saw
 * their own message and silence. Silence is indistinguishable from thinking,
 * which is the worst failure mode for trust: it reads as "the tedi is ignoring
 * me" rather than "the turn crashed". Every terminal failure now leaves a row in the thread.
 *
 * The reason is included because the operator's next action depends on it, but
 * it is flattened and truncated — a raw multi-line stack in a chat bubble is
 * noise, not evidence; the full error stays on the ledger event.
 */
export function turnFailureNoticeText(error: string): string {
	const reason = scrubText(error).replace(/\s+/g, " ").trim();
	const ownProvider = ownProviderFailedText(reason);
	if (ownProvider)
		return `This turn ended without a reply. Reason: ${ownProvider}`;
	const clipped =
		reason.length > 300 ? `${reason.slice(0, 297).trimEnd()}...` : reason;
	if (
		/\b(?:inference daily budget|inference (?:token )?budget) (?:is )?exhausted\b/i.test(
			reason,
		)
	) {
		return `This turn stopped before replying: the daily inference budget is exhausted. It will run again once the budget window resets. (${clipped})`;
	}
	return `This turn ended without a reply — it failed after being accepted, so nothing was produced. Reason: ${clipped || "unknown error"}`;
}
