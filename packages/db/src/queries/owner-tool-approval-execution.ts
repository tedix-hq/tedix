import { runtimeReceiptPolicyFence } from "@tedix/db/queries/approval-internals";
import { coreTable } from "../core-store/client";
import {
	coreStore,
	jsonRead,
	jsonWrite,
	jsonParameter,
	booleanValue,
	containsText,
} from "../core-store/dialect";
import { STALE_OWNER_TOOL_RUN_MS } from "@tedix/api-contract/utils/owner-tool-execution";
import {
	type SQL,
	and,
	desc,
	eq,
	gt,
	inArray,
	isNull,
	or,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../client";
import { workItems as d1WorkItems } from "../schema/work-items";
import { selectedStoredColumns } from "./work-items/factory-state";
import {
	type TediApprovalRequest,
	openOwnerToolRun,
	ownerToolRunStatus,
	tediApprovalRequests as d1TediApprovalRequests,
	approvalRequestStoredColumns,
} from "../schema/approvals";
import { tedis as d1Tedis } from "../schema/tedis";

/** The open request for this exact gateway call, so a retry never parks twice. */
export async function findPendingOwnerToolApproval(
	db: DbClient,
	input: { organizationId: string; fingerprint: string; now: string },
): Promise<{ id: string } | undefined> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const [row] = await db
		.select({ id: tediApprovalRequests.id })
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "pending"),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["fingerprint"])} = ${input.fingerprint}`,
			),
		)
		.orderBy(desc(tediApprovalRequests.createdAt))
		.limit(1);
	return row;
}

/**
 * The open request an agent parked for this tool on this Work, from
 * any of its Attempts or with any arguments. A retry returns it instead of
 * opening another card.
 */
export async function findPendingAgentToolApproval(
	db: DbClient,
	input: {
		organizationId: string;
		workItemId: string;
		principalId: string;
		appSlug: string;
		toolId: string;
		now: string;
	},
): Promise<TediApprovalRequest | undefined> {
	const table = coreTable(db, d1TediApprovalRequests);
	const [row] = await db
		.select(
			selectedStoredColumns(
				db,
				d1TediApprovalRequests,
				approvalRequestStoredColumns,
			),
		)
		.from(table)
		.where(
			and(
				eq(table.orgId, input.organizationId),
				eq(table.actionType, "mcp.tool_call"),
				eq(table.workItemId, input.workItemId),
				eq(table.status, "pending"),
				gt(table.expiresAt, input.now),
				sql`${jsonRead(db, table.payload, ["requestingAgent", "principalId"])} = ${input.principalId}`,
				sql`${jsonRead(db, table.payload, ["appSlug"])} = ${input.appSlug}`,
				sql`${jsonRead(db, table.payload, ["toolId"])} = ${input.toolId}`,
			),
		)
		// No ORDER BY: sorting on created_at steers D1 to the org+status index
		// and every pending request of the organization. Retries keep one card.
		.limit(1);
	return row;
}

/** Cancel one still-pending request that can no longer run. */
export async function cancelPendingApprovalRequest(
	db: DbClient,
	input: { id: string; organizationId: string; resolution: string },
): Promise<boolean> {
	const table = coreTable(db, d1TediApprovalRequests);
	const rows = await db
		.update(table)
		.set({
			status: "cancelled",
			resolvedAt: new Date().toISOString(),
			resolution: input.resolution,
		})
		.where(
			and(
				eq(table.id, input.id),
				eq(table.orgId, input.organizationId),
				eq(table.status, "pending"),
			),
		)
		.returning({ id: table.id });
	return rows.length === 1;
}

/**
 * Move a still-pending agent request to the agent's current Attempt and Work
 * revision. The stored call, and so what approving runs, stays the same.
 */
export async function rebindPendingAgentToolApproval(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		fromFingerprint: string;
		fingerprint: string;
		requestingAttemptId: string;
		requestingWorkVersion: number;
		requestingWorkScopeDigest: string;
	},
): Promise<boolean> {
	const table = coreTable(db, d1TediApprovalRequests);
	let payload: SQL = sql`${table.payload}`;
	for (const [key, value] of [
		["fingerprint", input.fingerprint],
		["requestingAttemptId", input.requestingAttemptId],
		["requestingWorkVersion", input.requestingWorkVersion],
		["requestingWorkScopeDigest", input.requestingWorkScopeDigest],
	] as const)
		payload = jsonWrite(db, payload, [key], value);
	const rows = await db
		.update(table)
		.set({ payload })
		.where(
			and(
				eq(table.id, input.id),
				eq(table.orgId, input.organizationId),
				eq(table.status, "pending"),
				sql`${jsonRead(db, table.payload, ["fingerprint"])} = ${input.fromFingerprint}`,
			),
		)
		.returning({ id: table.id });
	return rows.length === 1;
}

export async function findPersonalConnectionReadApproval(
	db: DbClient,
	input: { organizationId: string; fingerprint: string; now: string },
) {
	const table = coreTable(db, d1TediApprovalRequests);
	const [row] = await db
		.select({
			id: table.id,
			status: table.status,
			resolvedBy: table.resolvedBy,
		})
		.from(table)
		.where(
			and(
				eq(table.orgId, input.organizationId),
				eq(table.actionType, "connection.personal_read"),
				inArray(table.status, ["pending", "approved", "rejected"]),
				gt(table.expiresAt, input.now),
				isNull(table.consumedAt),
				sql`${jsonRead(db, table.payload, ["fingerprint"])} = ${input.fingerprint}`,
			),
		)
		.orderBy(desc(table.createdAt))
		.limit(1);
	return row;
}

/** A single approved gateway call can be claimed once, before dispatch. */
export async function consumeOwnerToolApproval(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		fingerprint: string;
		actionType?: "connection.personal_read";
		now: string;
		work?: { id: string; version: number };
	},
): Promise<boolean> {
	const workItems = coreTable(db, d1WorkItems);
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: sql`CASE WHEN ${tediApprovalRequests.executionStatus} = 'failed' THEN ${jsonWrite(db, jsonWrite(db, tediApprovalRequests.payload, ["consumedAt"], input.now), ["execution", "retryable"], false)} ELSE ${jsonWrite(db, tediApprovalRequests.payload, ["consumedAt"], input.now)} END`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				runtimeReceiptPolicyFence(db),
				eq(
					tediApprovalRequests.actionType,
					input.actionType ?? "mcp.tool_call",
				),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["fingerprint"])} = ${input.fingerprint}`,
				isNull(tediApprovalRequests.consumedAt),
				input.work
					? sql`EXISTS (SELECT 1 FROM ${workItems} WHERE ${workItems.orgId}=${input.organizationId} AND ${workItems.id}=${input.work.id} AND ${workItems.version}=${input.work.version} AND ${workItems.disposition}='accepted')`
					: undefined,
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length === 1;
}

/** The recorded outcome of an approved gateway call the platform ran itself. */
export interface OwnerToolApprovalExecution {
	status: "queued" | "running" | "executed" | "failed";
	nextAttemptAt?: string;
	startedAt: string;
	finishedAt?: string;
	/** Plain-language result for people: "Client deleted", "Scope 'x' required". */
	summary?: string;
	error?: string;
	/**
	 * A failure the platform caused (catalog lookup, transport) rather than
	 * the target refusing or changing; an owner may try the call once more.
	 */
	retryable?: boolean;
	/** 2 on the first retry an owner or admin started, and so on; absent on the first run. */
	attempt?: number;
	retriedBy?: string;
	/** Only the requester can send it again (no provider call was made). */
	actionBy?: "requester";
	/** An owner or admin cleared it from the waiting list; it never runs again. */
	dismissedAt?: string;
	dismissedBy?: string;
}

/**
 * Clear an approved call's unfinished or failed run from the waiting list.
 * Only a run nothing is working on can be dismissed: a queued continuation,
 * a failed run, or one cut off longer than `staleBefore` ago. A live run keeps
 * going until it finishes or queues its next continuation.
 * Dismissed runs are never retried, by a person or by the queue.
 */
export async function dismissOwnerToolApprovalExecution(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		now: string;
		dismissedBy: string;
		staleBefore: string;
	},
): Promise<boolean> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: jsonWrite(
				db,
				jsonWrite(
					db,
					tediApprovalRequests.payload,
					["execution", "dismissedAt"],
					input.now,
				),
				["execution", "dismissedBy"],
				input.dismissedBy,
			),
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				isNull(tediApprovalRequests.executionDismissedAt),
				sql`(
					${tediApprovalRequests.executionStatus} IN ('queued', 'failed')
					OR (${tediApprovalRequests.executionStatus} = 'running'
						AND ${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])} < ${input.staleBefore})
				)`,
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length === 1;
}

/**
 * Claim a retry of a failed platform-side execution. Only an approved,
 * unexpired, unconsumed request wins, and only when its last run failed or
 * started before `staleBefore` and never finished (the request that ran it
 * was cut off before the gateway consumed the approval, so nothing happened).
 * The gateway's consumed receipt keeps the call to one run; the losing side
 * of any race never executes.
 */
export async function reclaimOwnerToolApprovalExecution(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		now: string;
		retriedBy: string;
		staleBefore: string;
		/** 2 for the first retry, one more for each later retry. */
		attempt: number;
	},
): Promise<boolean> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const execution: OwnerToolApprovalExecution = {
		status: "running",
		startedAt: input.now,
		attempt: input.attempt,
		retriedBy: input.retriedBy,
	};
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			// Retain the deferral marker so a cut-off automatic retry can be recovered.
			payload:
				coreStore(db) === "postgres"
					? sql`${tediApprovalRequests.payload} || jsonb_build_object('execution', ${jsonParameter(db, execution)} || jsonb_build_object('nextAttemptAt', ${jsonRead(db, tediApprovalRequests.payload, ["execution", "nextAttemptAt"])}))`
					: sql`json_set(${tediApprovalRequests.payload}, '$.execution', json(json_set(${JSON.stringify(execution)}, '$.nextAttemptAt', ${jsonRead(db, tediApprovalRequests.payload, ["execution", "nextAttemptAt"])})))`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`(
					${tediApprovalRequests.executionStatus} = 'failed'
					OR (${tediApprovalRequests.executionStatus} = 'queued'
						AND ${jsonRead(db, tediApprovalRequests.payload, ["execution", "nextAttemptAt"])} <= ${input.now})
					OR (${tediApprovalRequests.executionStatus} = 'running'
						AND ${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])} < ${input.staleBefore})
				)`,
				isNull(tediApprovalRequests.consumedAt),
				isNull(tediApprovalRequests.executionDismissedAt),
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length === 1;
}

/**
 * Claim the one platform-side execution of an approved gateway call. Only an
 * approved, unexpired, never-claimed request wins; a re-settle, a second
 * approval path or a cancel race loses the update and never executes.
 */
export async function claimOwnerToolApprovalExecution(
	db: DbClient,
	input: { id: string; organizationId: string; now: string },
): Promise<boolean> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const execution: OwnerToolApprovalExecution = {
		status: "running",
		startedAt: input.now,
	};
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: jsonWrite(
				db,
				tediApprovalRequests.payload,
				["execution"],
				execution,
			),
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				runtimeReceiptPolicyFence(db),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["kind"])} = 'mcp_tool_call'`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["fingerprint"])} IS NOT NULL`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["execution"])} IS NULL`,
				isNull(tediApprovalRequests.consumedAt),
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length === 1;
}

/**
 * Queue the first run of an approved call that the background approval queue
 * should run instead of the request that approved it (a long bulk cleanup is
 * cut off when that request ends). Same guards as the inline claim.
 */
export async function queueOwnerToolApprovalExecution(
	db: DbClient,
	input: { id: string; organizationId: string; now: string },
): Promise<boolean> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const execution: OwnerToolApprovalExecution = {
		status: "queued",
		startedAt: input.now,
		nextAttemptAt: input.now,
	};
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: jsonWrite(
				db,
				tediApprovalRequests.payload,
				["execution"],
				execution,
			),
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["kind"])} = 'mcp_tool_call'`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["fingerprint"])} IS NOT NULL`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["execution"])} IS NULL`,
				isNull(tediApprovalRequests.consumedAt),
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length === 1;
}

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
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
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
			payload:
				coreStore(db) === "postgres"
					? sql`(${tediApprovalRequests.payload} - 'consumedAt') || jsonb_build_object('execution', ${jsonParameter(db, execution)}, 'transientRetries', coalesce(${jsonRead(db, tediApprovalRequests.payload, ["transientRetries"], "number")}, 0) + CASE WHEN ${tediApprovalRequests.executionStatus} = 'failed' THEN 1 ELSE 0 END)`
					: sql`json_set(json_remove(${tediApprovalRequests.payload}, '$.consumedAt'), '$.execution', json(${JSON.stringify(execution)}), '$.transientRetries', coalesce(${jsonRead(db, tediApprovalRequests.payload, ["transientRetries"], "number")}, 0) + (${tediApprovalRequests.executionStatus} = 'failed'))`,
		})
		.where(
			and(
				// Approved, a tool call, not dismissed: stated as
				// idx_approval_requests_open_execution's own condition, then
				// narrowed to the two run states this sweep can re-queue.
				openOwnerToolRun,
				sql`${ownerToolRunStatus} IN ('running', 'failed')`,
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["kind"])} = 'mcp_tool_call'`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["target", "transport"])} = 'rpc'`,
				// bound-params: CONTINUABLE_OWNER_TOOL_ENDPOINTS, a fixed one-entry list
				inArray(
					sql`${jsonRead(db, tediApprovalRequests.payload, ["target", "endpoint"])}`,
					[...input.endpoints],
				),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["args", "dryRun"], "boolean")} = ${booleanValue(db, false)}`,
				sql`(
					(${tediApprovalRequests.executionStatus} = 'running'
						AND ${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])} < ${input.staleBefore})
					OR (${tediApprovalRequests.executionStatus} = 'failed'
						AND coalesce(${jsonRead(db, tediApprovalRequests.payload, ["transientRetries"], "number")}, 0) < ${input.maxTransientRetries ?? 30}
						AND (${containsText(db, jsonRead(db, tediApprovalRequests.payload, ["execution", "error"]), "SERVICE_UNAVAILABLE")}
							OR ${containsText(db, jsonRead(db, tediApprovalRequests.payload, ["execution", "error"]), "timed out")}))
				)`,
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length;
}

/**
 * Re-arm an approved call whose tool reported more work under the same
 * approval (the archived-items purge stops at a per-call budget). Only the run
 * that the gateway consumed, identified by its `startedAt`, can re-arm it, and
 * only while the request is approved, unexpired and not dismissed. It stores
 * the narrowed arguments for the next run, queues it, and clears the consumed
 * mark so the gateway admits exactly one more run of those arguments.
 */
export async function continueOwnerToolApprovalExecution(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		/** The finished run's claim. */
		startedAt: string;
		now: string;
		args: Record<string, unknown>;
		execution: OwnerToolApprovalExecution;
		continuation: Record<string, unknown>;
	},
): Promise<boolean> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload:
				coreStore(db) === "postgres"
					? sql`(${tediApprovalRequests.payload} - 'consumedAt') || jsonb_build_object('args', ${jsonParameter(db, input.args)}, 'execution', ${jsonParameter(db, input.execution)}, 'continuation', ${jsonParameter(db, input.continuation)})`
					: sql`json_set(json_remove(${tediApprovalRequests.payload}, '$.consumedAt'), '$.args', json(${JSON.stringify(input.args)}), '$.execution', json(${JSON.stringify(input.execution)}), '$.continuation', json(${JSON.stringify(input.continuation)}))`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${tediApprovalRequests.executionStatus} = 'running'`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])} = ${input.startedAt}`,
				sql`${tediApprovalRequests.consumedAt} IS NOT NULL`,
				isNull(tediApprovalRequests.executionDismissedAt),
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length === 1;
}

/** Record how the claimed execution ended, on the request itself. */
export async function recordOwnerToolApprovalExecution(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		execution: OwnerToolApprovalExecution;
		/** Trusted gateway attestation that Site Builder never dispatched the tenant call. */
		credentialFailureBeforeDispatch?: boolean;
	},
): Promise<OwnerToolApprovalExecution | null> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const releaseCredentialFailure =
		input.credentialFailureBeforeDispatch === true &&
		input.execution.status === "failed" &&
		(input.execution.attempt ?? 1) < 2;
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload:
				coreStore(db) === "postgres"
					? sql`(CASE WHEN ${releaseCredentialFailure} THEN ${tediApprovalRequests.payload} - 'consumedAt' ELSE ${tediApprovalRequests.payload} END) || jsonb_build_object('execution', CASE WHEN ${releaseCredentialFailure} THEN ${jsonParameter(db, { ...input.execution, retryable: true })} WHEN ${tediApprovalRequests.consumedAt} IS NOT NULL THEN ${jsonParameter(db, { ...input.execution, retryable: false })} ELSE ${jsonParameter(db, input.execution)} END)`
					: releaseCredentialFailure
						? sql`json_set(json_remove(${tediApprovalRequests.payload}, '$.consumedAt'), '$.execution', json(${JSON.stringify({ ...input.execution, retryable: true })}))`
						: sql`json_set(${tediApprovalRequests.payload}, '$.execution', json(CASE WHEN ${tediApprovalRequests.consumedAt} IS NOT NULL THEN json_set(${JSON.stringify(input.execution)}, '$.retryable', json('false')) ELSE ${JSON.stringify(input.execution)} END))`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])} = ${input.execution.startedAt}`,
				...(releaseCredentialFailure
					? [sql`${tediApprovalRequests.executionStatus} = 'running'`]
					: []),
			),
		)
		.returning({ payload: tediApprovalRequests.payload });
	const execution = rows[0]?.payload.execution;
	return execution && typeof execution === "object" && !Array.isArray(execution)
		? (execution as unknown as OwnerToolApprovalExecution)
		: null;
}

/**
 * An approved, unexpired Home write authorizes one execution per approved
 * call: the slot is "<user|tenant>_<args digest>". The tenant slot exists
 * because a user-credential call that found no personal connection reached
 * no provider; its tenant fallback is the same approved call. Fallback only
 * runs user to tenant, so a tenant use also spends the user slot.
 */
export async function consumeHomeToolApprovalCall(
	db: DbClient,
	input: { id: string; organizationId: string; slot: string; now: string },
): Promise<boolean> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	if (!/^(?:user|tenant)_[0-9a-f]{64}$/.test(input.slot))
		throw new Error("Invalid Home approval call slot");
	const path = `$.consumedCalls.${input.slot}`;
	const userPath = path.replace("tenant_", "user_");
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload:
				coreStore(db) === "postgres"
					? sql`${tediApprovalRequests.payload} || jsonb_build_object('consumedCalls', coalesce(${jsonRead(db, tediApprovalRequests.payload, ["consumedCalls"], "json")}, '{}'::jsonb) || jsonb_build_object(${input.slot}::text, ${input.now}::text) || CASE WHEN ${jsonRead(db, tediApprovalRequests.payload, ["consumedCalls", input.slot.replace("tenant_", "user_")])} IS NULL THEN jsonb_build_object(${input.slot.replace("tenant_", "user_")}::text, ${input.now}::text) ELSE '{}'::jsonb END)`
					: sql`json_insert(json_set(${tediApprovalRequests.payload}, ${path}, ${input.now}), ${userPath}, ${input.now})`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				runtimeReceiptPolicyFence(db),
				eq(tediApprovalRequests.actionType, "home.tool_write"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["consumedCalls", input.slot])} IS NULL`,
			),
		)
		.returning({ id: tediApprovalRequests.id });
	return rows.length === 1;
}

/** Bounded anchor lookup for the canonical approval queue's tedi foreign key. */
export async function getApprovalAnchor(
	db: DbClient,
	organizationId: string,
	approverUserId?: string | null,
): Promise<{ id: string } | undefined> {
	const tedis = coreTable(db, d1Tedis);
	const [row] = await db
		.select({ id: tedis.id })
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, organizationId),
				isNull(tedis.retiredAt),
				approverUserId === null
					? eq(tedis.scope, "organization")
					: approverUserId
						? or(
								eq(tedis.scope, "organization"),
								and(
									eq(tedis.scope, "personal"),
									eq(tedis.ownerUserId, approverUserId),
								),
							)
						: undefined,
			),
		)
		.limit(1);
	return row;
}

/** Installation sweep: only explicitly deferred, unconsumed approved calls. */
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
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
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
			payload:
				coreStore(db) === "postgres"
					? sql`${tediApprovalRequests.payload} || jsonb_build_object('execution', ${jsonParameter(db, execution)} || jsonb_build_object('startedAt', ${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])}))`
					: sql`json_set(${tediApprovalRequests.payload}, '$.execution', json(json_set(${JSON.stringify(execution)}, '$.startedAt', ${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])})))`,
		})
		.where(
			and(
				openOwnerToolRun,
				sql`${ownerToolRunStatus} = 'running'`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["kind"])} = 'mcp_tool_call'`,
				sql`${jsonRead(db, tediApprovalRequests.payload, ["execution", "startedAt"])} < ${input.staleBefore}`,
				sql`${tediApprovalRequests.consumedAt} IS NOT NULL`,
			),
		)
		.returning({
			id: tediApprovalRequests.id,
			orgId: tediApprovalRequests.orgId,
			workItemId: tediApprovalRequests.workItemId,
		});
	return rows.map((row) => ({ ...row, error: execution.error! }));
}

export async function listDueOwnerToolApprovals(
	db: DbClient,
	now: string,
	limit = 100,
) {
	const table = coreTable(db, d1TediApprovalRequests);
	const postgres = coreStore(db) === "postgres";
	const started = jsonRead(db, table.payload, ["execution", "startedAt"]);
	const nextAttempt = jsonRead(db, table.payload, [
		"execution",
		"nextAttemptAt",
	]);
	return db
		.select(
			selectedStoredColumns(
				db,
				d1TediApprovalRequests,
				approvalRequestStoredColumns,
			),
		)
		.from(table)
		.where(
			and(
				// Approved, a tool call, not dismissed: stated as
				// idx_approval_requests_open_execution's own condition, then
				// narrowed to the two run states that can be due.
				openOwnerToolRun,
				sql`${table.executionStatus} IN ('queued', 'running')`,
				sql`${jsonRead(db, table.payload, ["kind"])} = 'mcp_tool_call'`,
				sql`(${table.executionStatus} = 'queued' OR (${table.executionStatus} = 'running' AND ${started} < ${new Date(Date.parse(now) - STALE_OWNER_TOOL_RUN_MS).toISOString()}))`,
				// A stale run is due whether or not a deferral scheduled it: a call run
				// inside the approving request has no nextAttemptAt when that request is cut off.
				sql`(${table.executionStatus} = 'running' OR ${nextAttempt} <= ${now})`,
				isNull(table.consumedAt),
			),
		)
		.orderBy(postgres ? sql`${nextAttempt} NULLS FIRST` : nextAttempt, table.id)
		.limit(limit);
}
