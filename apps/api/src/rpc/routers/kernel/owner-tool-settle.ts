/**
 * Owner tool approval settlement.
 *
 * A gateway call an owner or admin made directly (CLI, Code Mode, an app)
 * parks as an `mcp.tool_call` approval. Approving it used to do nothing until
 * the caller repeated the identical call with the request id; nobody did, so
 * approved deletions never ran. Now approval runs the stored call once, on
 * behalf of the requester, through the gateway that re-checks the target and
 * both members at apply time and consumes the approval. The result lands on
 * the request itself so the Approvals view can show "Done" or "Failed".
 *
 * Exactly-once: the pending→approved transition is the first latch, the
 * `$.execution` claim on the row is the second, and the gateway's
 * `consumedAt` is the third. A rejected, cancelled or expired request is
 * never claimed, so it never runs.
 *
 * One exception, for tools listed in `CONTINUABLE_OWNER_TOOL_ENDPOINTS`: a
 * bulk purge stops at a per-call budget, so after a run that made progress
 * but did not finish, the settlement stores narrowed arguments (only the
 * kinds left, resuming after the last item examined), queues the request and
 * clears the gateway's consumed mark, all in one conditional update owned by
 * that run. The approval-queue cron then runs it again, and the gateway admits
 * and consumes each run as before. It stops when the tool reports it is
 * complete, examined nothing, the run limit is reached or the approval expires.
 */

import {
	isExternalAgentEnrollment,
	isRequesterOnlyOwnerToolFailure,
	isRetryableOwnerToolExecution,
	isStaleOwnerToolRun,
	STALE_OWNER_TOOL_RUN_MS,
} from "@tedix/api-contract/utils/owner-tool-execution";
import {
	claimOwnerToolApprovalExecution,
	queueOwnerToolApprovalExecution,
	reclaimOwnerToolApprovalExecution,
	recordOwnerToolApprovalExecution,
} from "@tedix/db/queries/owner-tool-approvals/execution";
import {
	failConsumedStaleOwnerToolRuns,
	listDueOwnerToolApprovals,
	requeueStaleContinuableOwnerToolApprovals,
} from "@tedix/db/queries/owner-tool-approvals/sweeps";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import type { BaseContext } from "../../orpc";
import {
	CONTINUABLE_OWNER_TOOL_ENDPOINTS,
	isContinuableCall,
	parseOwnerToolCallPayload,
	parseOwnerToolContinuation,
} from "./owner-tool-continuations";
import {
	hasVerifiedRequesterGrant,
	noticeOwnerToolCallNotRun,
	type OwnerToolRunOutcome,
	runOwnerToolCall,
} from "./owner-tool-run";
import { nowIso } from "./runtime-shared";

/**
 * Run the stored call once after approval. Returns `not_applicable` for every
 * other payload kind and for a non-approving decision; `unknown` when the
 * claim was lost or the record could not be read.
 */
export async function settleOwnerToolCallApproval(
	context: BaseContext,
	input: {
		approval: TediApprovalRequest;
		status: "approved" | "rejected" | "cancelled";
	},
): Promise<OwnerToolRunOutcome | "unknown" | "not_applicable"> {
	if (input.approval.actionType !== "mcp.tool_call") return "not_applicable";
	const payload = parseOwnerToolCallPayload(input.approval.payload);
	if (!payload || input.status !== "approved") return "not_applicable";
	// The CLI resumes this approval and receives its one-time credential.
	if (isExternalAgentEnrollment(payload.target)) return "not_applicable";
	if (payload.execution)
		return payload.execution.status === "executed"
			? "succeeded"
			: payload.execution.status === "failed"
				? "failed"
				: payload.execution.status === "queued"
					? "queued"
					: "unknown";
	const startedAt = nowIso();
	// A continuable call runs from the approval queue; run inside the request
	// that approved it, it was cut off when that request ended.
	if (isContinuableCall(payload))
		return (await queueOwnerToolApprovalExecution(context.db, {
			id: input.approval.id,
			organizationId: input.approval.orgId,
			now: startedAt,
		}))
			? "queued"
			: "unknown";
	const claimed = await claimOwnerToolApprovalExecution(context.db, {
		id: input.approval.id,
		organizationId: input.approval.orgId,
		now: startedAt,
	});
	if (!claimed) return "unknown";
	const run = runOwnerToolCall(context, {
		approval: input.approval,
		payload,
		startedAt,
	});
	// The approver's client can go away mid-run (an agent script that runs out
	// of memory cancels this request). Keep the claimed run alive so it still
	// reaches the gateway; if even that is cut off, the approval queue reruns
	// it once it is stale.
	context.waitUntil?.(run);
	return run;
}

export type OwnerToolRetryRefusal =
	| "not_owner_tool_call"
	| "not_failed"
	| "still_running"
	| "not_retryable"
	| "expired"
	| "requester_must_retry"
	| "outcome_unknown"
	| "dismissed"
	| "claim_lost";

/**
 * Try a failed platform-side execution once more, for an owner or admin. The
 * same re-check-then-run-once rules apply: the request must still be approved
 * and unexpired, requester and approver must still hold authority, and the
 * gateway re-matches and consumes the approval. A run that never finished
 * (cut off before the gateway consumed the approval) counts as a failed run.
 * Returns the claimed run, or why the retry was refused without running
 * anything. The caller decides whether to await the run or let it finish
 * after the response.
 */
export async function retryOwnerToolCallExecution(
	context: BaseContext,
	input: {
		approval: TediApprovalRequest;
		retriedBy: string;
	},
): Promise<{ run: Promise<OwnerToolRunOutcome> } | OwnerToolRetryRefusal> {
	if (input.approval.actionType !== "mcp.tool_call")
		return "not_owner_tool_call";
	const payload = parseOwnerToolCallPayload(input.approval.payload);
	if (!payload || input.approval.status !== "approved")
		return "not_owner_tool_call";
	const execution = payload.execution;
	if (!execution || execution.status === "executed") return "not_failed";
	const recorded = input.approval.payload as Record<string, unknown>;
	const dismissed =
		recorded.execution &&
		typeof recorded.execution === "object" &&
		typeof (recorded.execution as Record<string, unknown>).dismissedAt ===
			"string";
	if (dismissed) return "dismissed";
	const now = Date.now();
	if (execution.status === "running" && !isStaleOwnerToolRun(execution, now))
		return "still_running";
	// The gateway consumed the approval before the run was cut off: the target
	// may already have changed, so the call is never run a second time.
	if (typeof recorded.consumedAt === "string") return "outcome_unknown";
	const requesterOnly = isRequesterOnlyOwnerToolFailure(execution);
	if (
		requesterOnly &&
		(!payload.initiatedByUserId ||
			!hasVerifiedRequesterGrant(
				context,
				payload,
				payload.initiatedByUserId,
				input.approval.orgId,
			))
	)
		return "requester_must_retry";
	if (!requesterOnly && !isRetryableOwnerToolExecution(execution, now))
		return "not_retryable";
	if (Date.parse(input.approval.expiresAt) <= now) return "expired";
	const startedAt = new Date(now).toISOString();
	const attempt = (execution.attempt ?? 1) + 1;
	const claimed = await reclaimOwnerToolApprovalExecution(context.db, {
		id: input.approval.id,
		organizationId: input.approval.orgId,
		now: startedAt,
		retriedBy: input.retriedBy,
		attempt,
		staleBefore: new Date(now - STALE_OWNER_TOOL_RUN_MS).toISOString(),
	});
	if (!claimed) return "claim_lost";
	return {
		run: runOwnerToolCall(context, {
			approval: input.approval,
			payload,
			startedAt,
			retry: { retriedBy: input.retriedBy, attempt },
		}),
	};
}

/** How long one approval-queue tick keeps running continuing calls back to back. */
export const OWNER_TOOL_QUEUE_TICK_BUDGET_MS = 30_000;

/**
 * Runs due queued calls: those a tool limit deferred, and those continuing
 * under their approval (which run again in the same tick while time allows).
 * Reuses the stored call and gateway fences; never manufactures a connection grant.
 */
export async function runQueuedOwnerToolApprovals(
	context: BaseContext,
	options: { budgetMs?: number; now?: () => number } = {},
) {
	const now = options.now ?? Date.now;
	const deadline =
		now() + (options.budgetMs ?? OWNER_TOOL_QUEUE_TICK_BUDGET_MS);
	const tick = { executed: 0 };
	const startedAt = Date.now();
	await requeueStaleContinuableOwnerToolApprovals(context.db, {
		now: new Date(startedAt).toISOString(),
		staleBefore: new Date(startedAt - STALE_OWNER_TOOL_RUN_MS).toISOString(),
		endpoints: [...CONTINUABLE_OWNER_TOOL_ENDPOINTS],
	});
	// A cut-off run the gateway already consumed can't run again; end it so it
	// stops showing as running. Unconsumed cut-off runs are due below and rerun.
	for (const ended of await failConsumedStaleOwnerToolRuns(context.db, {
		now: new Date(startedAt).toISOString(),
		staleBefore: new Date(startedAt - STALE_OWNER_TOOL_RUN_MS).toISOString(),
	}))
		if (ended.workItemId)
			await noticeOwnerToolCallNotRun(context, {
				organizationId: ended.orgId,
				workItemId: ended.workItemId,
				approvalRequestId: ended.id,
				error: ended.error,
			});
	// The first due call always runs; later ones only while time is left.
	const mayStart = () => tick.executed === 0 || now() < deadline;
	while (mayStart()) {
		const before = tick.executed;
		await runDueOwnerToolApprovals(context, tick, mayStart);
		if (tick.executed === before) break;
	}
	return tick.executed;
}

async function runDueOwnerToolApprovals(
	context: BaseContext,
	tick: { executed: number },
	mayStart: () => boolean,
) {
	const rows = await listDueOwnerToolApprovals(context.db, nowIso());
	for (const approval of rows) {
		// Expired requests are always closed; new runs start only while time is left.
		const payload = parseOwnerToolCallPayload(approval.payload);
		if (!payload?.execution) continue;
		const continuing =
			parseOwnerToolContinuation(
				(approval.payload as Record<string, unknown>).continuation,
			) !== null;
		if (Date.parse(approval.expiresAt) <= Date.now()) {
			const error = continuing
				? "The approval expired before the call finished. Request a new approval for the rest."
				: "The approval expired before the call could run. Request a new approval.";
			const recorded = await recordOwnerToolApprovalExecution(context.db, {
				id: approval.id,
				organizationId: approval.orgId,
				execution: {
					status: "failed",
					startedAt: payload.execution.startedAt,
					finishedAt: nowIso(),
					error,
					retryable: false,
				},
			});
			if (recorded && payload.workItemId)
				await noticeOwnerToolCallNotRun(context, {
					organizationId: approval.orgId,
					workItemId: payload.workItemId,
					approvalRequestId: approval.id,
					toolId: payload.toolId,
					error,
				});
			continue;
		}
		if (!mayStart()) continue;
		const startedAt = nowIso();
		const attempt = continuing ? 1 : (payload.execution.attempt ?? 1) + 1;
		const claimed = await reclaimOwnerToolApprovalExecution(context.db, {
			id: approval.id,
			organizationId: approval.orgId,
			now: startedAt,
			retriedBy: continuing ? "approval-continuation" : "approval-queue",
			attempt,
			staleBefore: new Date(Date.now() - STALE_OWNER_TOOL_RUN_MS).toISOString(),
		});
		if (!claimed) continue;
		await runOwnerToolCall(context, {
			approval,
			payload,
			startedAt,
			// A continuing run is the next step of the approved call, not a retry.
			...(continuing
				? {}
				: { retry: { retriedBy: "approval-queue", attempt } }),
		});
		tick.executed++;
	}
}
