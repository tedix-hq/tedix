import { STALE_OWNER_TOOL_RUN_MS } from "@tedix/api-contract/utils/owner-tool-execution";
import { and, gt, inArray, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	booleanValue,
	containsText,
	jsonParameter,
	jsonRead,
} from "../../core-store/pg-sql";
import { tediApprovalRequests } from "../../schema-pg/tables/tedis";
import {
	approvalRequestStoredColumns,
	openOwnerToolRun,
	ownerToolRunStatus,
} from "../../schema/approvals";
import { announceApprovalChange } from "../../core-store/work-change";
import { selectedStoredColumns } from "../work-items/factory-state";
import type { OwnerToolApprovalExecution } from "./execution";

/**
 * Re-queue deleting runs of continuable tools that were cut off mid-run. Only
 * for endpoints whose every run re-checks the same per-item rules (the
 * archived-items purge), so running the approved call again cannot do more
 * than the owner approved. Clears the consumed mark so the gateway admits
 * one more run; the run limit and approval expiry still bound it.
 *
 * A run that failed because the database was busy or the gateway timed out
 * is re-queued the same way, at most `maxTransientRetries` times per approval.
 */
export async function requeueStaleContinuableOwnerToolApprovals(
	db: DbClient,
	input: {
		now: string;
		staleBefore: string;
		endpoints: readonly string[];
		maxTransientRetries?: number;
	},
): Promise<number> {
	if (input.endpoints.length === 0) return 0;
	const execution: OwnerToolApprovalExecution = {
		status: "queued",
		startedAt: input.now,
		nextAttemptAt: input.now,
		summary: "Continuing after an interrupted run",
	};
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: sql`(${tediApprovalRequests.payload} - 'consumedAt') || jsonb_build_object('execution', ${jsonParameter(execution)}, 'transientRetries', coalesce(${jsonRead(tediApprovalRequests.payload, ["transientRetries"], "number")}, 0) + CASE WHEN ${tediApprovalRequests.executionStatus} = 'failed' THEN 1 ELSE 0 END)`,
		})
		.where(
			and(
				// Approved, a tool call, not dismissed: stated as
				// idx_approval_requests_open_execution's own condition, then
				// narrowed to the two run states this sweep can re-queue.
				openOwnerToolRun,
				sql`${ownerToolRunStatus} IN ('running', 'failed')`,
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(tediApprovalRequests.payload, ["kind"])} = 'mcp_tool_call'`,
				sql`${jsonRead(tediApprovalRequests.payload, ["target", "transport"])} = 'rpc'`,
				// bound-params: CONTINUABLE_OWNER_TOOL_ENDPOINTS, a fixed one-entry list
				inArray(
					sql`${jsonRead(tediApprovalRequests.payload, ["target", "endpoint"])}`,
					[...input.endpoints],
				),
				sql`${jsonRead(tediApprovalRequests.payload, ["args", "dryRun"], "boolean")} = ${booleanValue(false)}`,
				sql`(
					(${tediApprovalRequests.executionStatus} = 'running'
						AND ${jsonRead(tediApprovalRequests.payload, ["execution", "startedAt"])} < ${input.staleBefore})
					OR (${tediApprovalRequests.executionStatus} = 'failed'
						AND coalesce(${jsonRead(tediApprovalRequests.payload, ["transientRetries"], "number")}, 0) < ${input.maxTransientRetries ?? 30}
						AND (${containsText(jsonRead(tediApprovalRequests.payload, ["execution", "error"]), "SERVICE_UNAVAILABLE")}
							OR ${containsText(jsonRead(tediApprovalRequests.payload, ["execution", "error"]), "timed out")}))
				)`,
			),
		)
		.returning({
			id: tediApprovalRequests.id,
			orgId: tediApprovalRequests.orgId,
		});
	for (const orgId of new Set(rows.map((row) => row.orgId)))
		announceApprovalChange(orgId);
	return rows.length;
}

/**
 * End runs that were cut off after the gateway consumed the approval. The
 * call may have changed the target, so it is never run again; the record
 * says the outcome is unknown instead of staying "running" forever.
 * Returns the ended requests, so the Work that asked can be told.
 */
export async function failConsumedStaleOwnerToolRuns(
	db: DbClient,
	input: { now: string; staleBefore: string },
): Promise<
	{ id: string; orgId: string; workItemId: string | null; error: string }[]
> {
	const execution: OwnerToolApprovalExecution = {
		status: "failed",
		startedAt: input.now,
		finishedAt: input.now,
		error:
			"The run was cut off after the call started, so it may or may not have taken effect. Check the result before requesting it again.",
		retryable: false,
	};
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: sql`${tediApprovalRequests.payload} || jsonb_build_object('execution', ${jsonParameter(execution)} || jsonb_build_object('startedAt', ${jsonRead(tediApprovalRequests.payload, ["execution", "startedAt"])}))`,
		})
		.where(
			and(
				openOwnerToolRun,
				sql`${ownerToolRunStatus} = 'running'`,
				sql`${jsonRead(tediApprovalRequests.payload, ["kind"])} = 'mcp_tool_call'`,
				sql`${jsonRead(tediApprovalRequests.payload, ["execution", "startedAt"])} < ${input.staleBefore}`,
				sql`${tediApprovalRequests.consumedAt} IS NOT NULL`,
			),
		)
		.returning({
			id: tediApprovalRequests.id,
			orgId: tediApprovalRequests.orgId,
			workItemId: tediApprovalRequests.workItemId,
		});
	for (const orgId of new Set(rows.map((row) => row.orgId)))
		announceApprovalChange(orgId);
	return rows.map((row) => ({ ...row, error: execution.error! }));
}

export async function listDueOwnerToolApprovals(
	db: DbClient,
	now: string,
	limit = 100,
) {
	const started = jsonRead(tediApprovalRequests.payload, [
		"execution",
		"startedAt",
	]);
	const nextAttempt = jsonRead(tediApprovalRequests.payload, [
		"execution",
		"nextAttemptAt",
	]);
	return db
		.select(
			selectedStoredColumns(tediApprovalRequests, approvalRequestStoredColumns),
		)
		.from(tediApprovalRequests)
		.where(
			and(
				// Approved, a tool call, not dismissed: stated as
				// idx_approval_requests_open_execution's own condition, then
				// narrowed to the two run states that can be due.
				openOwnerToolRun,
				sql`${tediApprovalRequests.executionStatus} IN ('queued', 'running')`,
				sql`${jsonRead(tediApprovalRequests.payload, ["kind"])} = 'mcp_tool_call'`,
				sql`(${tediApprovalRequests.executionStatus} = 'queued' OR (${tediApprovalRequests.executionStatus} = 'running' AND ${started} < ${new Date(Date.parse(now) - STALE_OWNER_TOOL_RUN_MS).toISOString()}))`,
				// A stale run is due whether or not a deferral scheduled it: a call run
				// inside the approving request has no nextAttemptAt when that request is cut off.
				sql`(${tediApprovalRequests.executionStatus} = 'running' OR ${nextAttempt} <= ${now})`,
				isNull(tediApprovalRequests.consumedAt),
			),
		)
		.orderBy(sql`${nextAttempt} NULLS FIRST`, tediApprovalRequests.id)
		.limit(limit);
}
