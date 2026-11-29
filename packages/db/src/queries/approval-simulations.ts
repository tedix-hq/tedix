/** Append-only persistence for approval execution receipts. */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, asc, eq, gt, or, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import {
	type ApprovalExecutionError,
	type ApprovalExecutionProviderReceiptRef,
	type TediApprovalExecutionReceipt,
	tediApprovalExecutionReceipts as d1TediApprovalExecutionReceipts,
} from "../schema/approval-simulations";
import { tediApprovalRequests as d1TediApprovalRequests } from "../schema/approvals";

export class ApprovalSimulationScopeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ApprovalSimulationScopeError";
	}
}

export class AppendOnlyApprovalRecordConflictError extends Error {
	constructor(kind: string) {
		super(`${kind} idempotency key already exists with different content`);
		this.name = "AppendOnlyApprovalRecordConflictError";
	}
}

interface RecordApprovalExecutionReceiptBase {
	id: string;
	organizationId: string;
	approvalRequestId: string;
	idempotencyKey: string;
	canonicalInputHash: string;
	recordHash: string;
	baselineFenceOutcome: "matched" | "stale" | "not_checked";
	providerReceiptRefs: ApprovalExecutionProviderReceiptRef[];
	executedAt: string;
	createdAt: string;
}

export type RecordApprovalExecutionReceiptParams =
	| (RecordApprovalExecutionReceiptBase & {
			outcome: "succeeded";
			observedResult: Record<string, JsonValue>;
			observedError?: never;
	  })
	| (RecordApprovalExecutionReceiptBase & {
			outcome: "failed";
			observedResult?: never;
			observedError: ApprovalExecutionError;
	  });

async function requireApprovalRequest(
	db: DbQueryClient,
	organizationId: string,
	approvalRequestId: string,
): Promise<void> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const rows = await db
		.select({ id: tediApprovalRequests.id })
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, organizationId),
				eq(tediApprovalRequests.id, approvalRequestId),
			),
		)
		.limit(1);
	if (!rows[0]) {
		throw new ApprovalSimulationScopeError(
			`Approval request ${approvalRequestId} is not in organization ${organizationId}`,
		);
	}
}

export interface ApprovalProvenancePageOptions {
	limit: number;
	cursor?: { timestamp: string; id: string };
}

export async function hasApprovalProvenanceRequest(
	db: DbQueryClient,
	input: { organizationId: string; approvalRequestId: string },
): Promise<boolean> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const rows = await db
		.select({ id: tediApprovalRequests.id })
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.id, input.approvalRequestId),
			),
		)
		.limit(1);
	return rows.length > 0;
}

function provenancePageLimit(limit: number): number {
	if (!Number.isInteger(limit) || limit < 1 || limit > 25)
		throw new RangeError(
			"Approval provenance page limit must be between 1 and 25",
		);
	return limit;
}

/** Immutable history ordered by (executed_at, id); a timestamp tie never loses a row. */
export async function listApprovalExecutionReceiptPage(
	db: DbQueryClient,
	input: { organizationId: string; approvalRequestId: string },
	options: ApprovalProvenancePageOptions,
): Promise<{
	records: TediApprovalExecutionReceipt[];
	nextCursor: { timestamp: string; id: string } | null;
}> {
	const tediApprovalExecutionReceipts = coreTable(
		db,
		d1TediApprovalExecutionReceipts,
	);
	const limit = provenancePageLimit(options.limit);
	const cursor = options.cursor;
	const rows = await db
		.select()
		.from(tediApprovalExecutionReceipts)
		.where(
			and(
				eq(tediApprovalExecutionReceipts.organizationId, input.organizationId),
				eq(
					tediApprovalExecutionReceipts.approvalRequestId,
					input.approvalRequestId,
				),
				cursor
					? or(
							gt(tediApprovalExecutionReceipts.executedAt, cursor.timestamp),
							and(
								eq(tediApprovalExecutionReceipts.executedAt, cursor.timestamp),
								gt(tediApprovalExecutionReceipts.id, cursor.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(
			asc(tediApprovalExecutionReceipts.executedAt),
			asc(tediApprovalExecutionReceipts.id),
		)
		.limit(limit + 1);
	const records = rows.slice(0, limit);
	const last = records.at(-1);
	return {
		records,
		nextCursor:
			rows.length > limit && last
				? { timestamp: last.executedAt, id: last.id }
				: null,
	};
}

/** For a freshly admitted approval in the same organization; strict conflicts
 * roll back the containing settlement batch rather than hiding a lost receipt. */
export function buildInsertApprovalExecutionReceiptStatement(
	db: DbQueryClient,
	input: RecordApprovalExecutionReceiptParams,
) {
	const tediApprovalExecutionReceipts = coreTable(
		db,
		d1TediApprovalExecutionReceipts,
	);
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	if (input.baselineFenceOutcome !== "not_checked")
		throw new Error(
			"Batched Home receipt requires an unchecked baseline fence",
		);
	return db
		.insert(tediApprovalExecutionReceipts)
		.values({
			...input,
			// NOT NULL turns a missing or cross-tenant approval into a batch rollback.
			recordHash: sql`case when exists (
    select 1 from ${tediApprovalRequests}
    where ${tediApprovalRequests.id} = ${input.approvalRequestId}
     and ${tediApprovalRequests.orgId} = ${input.organizationId}
     and ${tediApprovalRequests.status} = 'approved'
   ) then ${input.recordHash} else null end`,
			observedResult:
				input.outcome === "succeeded" ? input.observedResult : null,
			observedError: input.outcome === "failed" ? input.observedError : null,
		})
		.returning();
}

export async function recordApprovalExecutionReceipt(
	db: DbQueryClient,
	input: RecordApprovalExecutionReceiptParams,
): Promise<TediApprovalExecutionReceipt> {
	const tediApprovalExecutionReceipts = coreTable(
		db,
		d1TediApprovalExecutionReceipts,
	);
	if (input.baselineFenceOutcome === "stale" && input.outcome === "succeeded") {
		throw new Error(
			"A stale baseline fence cannot produce a successful receipt",
		);
	}
	await requireApprovalRequest(
		db,
		input.organizationId,
		input.approvalRequestId,
	);
	const rows = await db
		.insert(tediApprovalExecutionReceipts)
		.values({
			...input,
			observedResult:
				input.outcome === "succeeded" ? input.observedResult : null,
			observedError: input.outcome === "failed" ? input.observedError : null,
		})
		.onConflictDoNothing()
		.returning();
	if (rows[0]) return rows[0];
	const existingRows = await db
		.select()
		.from(tediApprovalExecutionReceipts)
		.where(
			and(
				eq(tediApprovalExecutionReceipts.organizationId, input.organizationId),
				eq(
					tediApprovalExecutionReceipts.approvalRequestId,
					input.approvalRequestId,
				),
				eq(tediApprovalExecutionReceipts.idempotencyKey, input.idempotencyKey),
			),
		)
		.limit(1);
	const existing = existingRows[0];
	if (existing?.recordHash === input.recordHash) return existing;
	throw new AppendOnlyApprovalRecordConflictError("Execution receipt");
}

export async function listApprovalExecutionReceipts(
	db: DbQueryClient,
	input: { organizationId: string; approvalRequestId: string },
): Promise<TediApprovalExecutionReceipt[]> {
	const tediApprovalExecutionReceipts = coreTable(
		db,
		d1TediApprovalExecutionReceipts,
	);
	return db
		.select()
		.from(tediApprovalExecutionReceipts)
		.where(
			and(
				eq(tediApprovalExecutionReceipts.organizationId, input.organizationId),
				eq(
					tediApprovalExecutionReceipts.approvalRequestId,
					input.approvalRequestId,
				),
			),
		)
		.orderBy(
			asc(tediApprovalExecutionReceipts.executedAt),
			asc(tediApprovalExecutionReceipts.id),
		);
}
