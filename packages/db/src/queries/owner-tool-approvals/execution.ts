import { announceApprovalChange } from "../../core-store/work-change";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { jsonParameter, jsonRead, jsonWrite } from "../../core-store/pg-sql";
import { runtimeReceiptPolicyFence } from "../approval-internals";
import { tediApprovalRequests } from "../../schema-pg/tables/tedis";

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
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: jsonWrite(
				jsonWrite(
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
						AND ${jsonRead(tediApprovalRequests.payload, ["execution", "startedAt"])} < ${input.staleBefore})
				)`,
			),
		)
		.returning({ id: tediApprovalRequests.id });
	if (rows.length) announceApprovalChange(input.organizationId);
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
			payload: sql`${tediApprovalRequests.payload} || jsonb_build_object('execution', ${jsonParameter(execution)} || jsonb_build_object('nextAttemptAt', ${jsonRead(tediApprovalRequests.payload, ["execution", "nextAttemptAt"])}))`,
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
						AND ${jsonRead(tediApprovalRequests.payload, ["execution", "nextAttemptAt"])} <= ${input.now})
					OR (${tediApprovalRequests.executionStatus} = 'running'
						AND ${jsonRead(tediApprovalRequests.payload, ["execution", "startedAt"])} < ${input.staleBefore})
				)`,
				isNull(tediApprovalRequests.consumedAt),
				isNull(tediApprovalRequests.executionDismissedAt),
			),
		)
		.returning({ id: tediApprovalRequests.id });
	if (rows.length) announceApprovalChange(input.organizationId);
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
	const execution: OwnerToolApprovalExecution = {
		status: "running",
		startedAt: input.now,
	};
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: jsonWrite(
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
				sql`${jsonRead(tediApprovalRequests.payload, ["kind"])} = 'mcp_tool_call'`,
				sql`${jsonRead(tediApprovalRequests.payload, ["fingerprint"])} IS NOT NULL`,
				sql`${jsonRead(tediApprovalRequests.payload, ["execution"])} IS NULL`,
				isNull(tediApprovalRequests.consumedAt),
			),
		)
		.returning({ id: tediApprovalRequests.id });
	if (rows.length) announceApprovalChange(input.organizationId);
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
	const execution: OwnerToolApprovalExecution = {
		status: "queued",
		startedAt: input.now,
		nextAttemptAt: input.now,
	};
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: jsonWrite(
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
				sql`${jsonRead(tediApprovalRequests.payload, ["kind"])} = 'mcp_tool_call'`,
				sql`${jsonRead(tediApprovalRequests.payload, ["fingerprint"])} IS NOT NULL`,
				sql`${jsonRead(tediApprovalRequests.payload, ["execution"])} IS NULL`,
				isNull(tediApprovalRequests.consumedAt),
			),
		)
		.returning({ id: tediApprovalRequests.id });
	if (rows.length) announceApprovalChange(input.organizationId);
	return rows.length === 1;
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
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: sql`(${tediApprovalRequests.payload} - 'consumedAt') || jsonb_build_object('args', ${jsonParameter(input.args)}, 'execution', ${jsonParameter(input.execution)}, 'continuation', ${jsonParameter(input.continuation)})`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "approved"),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${tediApprovalRequests.executionStatus} = 'running'`,
				sql`${jsonRead(tediApprovalRequests.payload, ["execution", "startedAt"])} = ${input.startedAt}`,
				sql`${tediApprovalRequests.consumedAt} IS NOT NULL`,
				isNull(tediApprovalRequests.executionDismissedAt),
			),
		)
		.returning({ id: tediApprovalRequests.id });
	if (rows.length) announceApprovalChange(input.organizationId);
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
	const releaseCredentialFailure =
		input.credentialFailureBeforeDispatch === true &&
		input.execution.status === "failed" &&
		(input.execution.attempt ?? 1) < 2;
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: sql`(CASE WHEN ${releaseCredentialFailure} THEN ${tediApprovalRequests.payload} - 'consumedAt' ELSE ${tediApprovalRequests.payload} END) || jsonb_build_object('execution', CASE WHEN ${releaseCredentialFailure} THEN ${jsonParameter({ ...input.execution, retryable: true })} WHEN ${tediApprovalRequests.consumedAt} IS NOT NULL THEN ${jsonParameter({ ...input.execution, retryable: false })} ELSE ${jsonParameter(input.execution)} END)`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				sql`${jsonRead(tediApprovalRequests.payload, ["execution", "startedAt"])} = ${input.execution.startedAt}`,
				...(releaseCredentialFailure
					? [sql`${tediApprovalRequests.executionStatus} = 'running'`]
					: []),
			),
		)
		.returning({ payload: tediApprovalRequests.payload });
	if (rows.length) announceApprovalChange(input.organizationId);
	const execution = rows[0]?.payload.execution;
	return execution && typeof execution === "object" && !Array.isArray(execution)
		? (execution as unknown as OwnerToolApprovalExecution)
		: null;
}
