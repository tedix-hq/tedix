import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import {
	type TediRationaleRecord,
	tediRationaleRecords as schemaTediRationaleRecords,
} from "../../schema/rationale-records";
import { type RationaleProofRef, resolveOutcomeStatusForProof } from "./proof";
import { getRationaleRecordById } from "./reads";

export interface CreateRationaleRecordParams {
	id: string;
	tediId: string;
	orgId: string;
	action: string;
	rationale: string;
	category: string;
	confidence: number;
	evidence: Record<string, JsonValue>;
	approvalRequestId?: string;
	objectiveId?: string;
	/** Execution link (WS1): runtime run this decision belongs to. */
	runId?: string;
	/** Execution link (WS1): Work Item this decision serves. */
	workItemId?: string;
	/** Execution link (WS1): tool-call refs from the runtime event ledger. */
	toolCallRefs?: string[];
	createdAt: string;
}

export interface CompleteRationaleRecordParams {
	outcome: string;
	outcomeStatus: "success" | "failure" | "partial";
	/**
	 * Span-checkable proof for a `success` claim. Required for `success` —
	 * without it the record is stored as `unverified` (proof-gated disposition,
	 * mirroring Work Items).
	 */
	proofRef?: RationaleProofRef;
	completedAt: string;
	pendingOnly?: boolean;
}

/**
 * WS1 invariant: a rationale record is an evidence-linked decision episode or
 * it is rejected. Throws unless at least one execution link is present.
 * Enforced here (below every write path) so no caller can bypass it.
 */
export function assertRationaleExecutionLinked(
	params: Pick<
		CreateRationaleRecordParams,
		"runId" | "workItemId" | "toolCallRefs"
	>,
): void {
	const linked = Boolean(
		params.runId?.trim() ||
		params.workItemId?.trim() ||
		(params.toolCallRefs && params.toolCallRefs.length > 0),
	);
	if (!linked) {
		throw new Error(
			"UNLINKED_RATIONALE: rationale records require at least one execution link (runId, workItemId, or toolCallRefs)",
		);
	}
}

/**
 * Create a new rationale record
 */
export async function createRationaleRecord(
	db: DbClient,
	data: CreateRationaleRecordParams,
): Promise<TediRationaleRecord> {
	const tediRationaleRecords = coreTable(db, schemaTediRationaleRecords);
	assertRationaleExecutionLinked(data);
	const results = await db
		.insert(tediRationaleRecords)
		.values({
			id: data.id,
			tediId: data.tediId,
			orgId: data.orgId,
			action: data.action,
			rationale: data.rationale,
			category: data.category,
			confidence: data.confidence,
			evidence: data.evidence,
			outcomeStatus: "pending",
			approvalRequestId: data.approvalRequestId ?? null,
			objectiveId: data.objectiveId ?? null,
			runId: data.runId ?? null,
			workItemId: data.workItemId ?? null,
			toolCallRefs: data.toolCallRefs ?? null,
			createdAt: data.createdAt,
		})
		.returning();
	const created = results[0];
	if (!created)
		throw new Error(`Failed to create rationale record: ${data.id}`);
	return created;
}

/**
 * Create a rationale record exactly once by caller-derived primary key. A
 * concurrent replay that loses the insert race reads the winning row instead
 * of creating a second Tedix OS decision.
 */
export async function createRationaleRecordIdempotent(
	db: DbClient,
	data: CreateRationaleRecordParams,
): Promise<{ record: TediRationaleRecord; created: boolean }> {
	const tediRationaleRecords = coreTable(db, schemaTediRationaleRecords);
	assertRationaleExecutionLinked(data);
	const inserted = await db
		.insert(tediRationaleRecords)
		.values({
			id: data.id,
			tediId: data.tediId,
			orgId: data.orgId,
			action: data.action,
			rationale: data.rationale,
			category: data.category,
			confidence: data.confidence,
			evidence: data.evidence,
			outcomeStatus: "pending",
			approvalRequestId: data.approvalRequestId ?? null,
			objectiveId: data.objectiveId ?? null,
			runId: data.runId ?? null,
			workItemId: data.workItemId ?? null,
			toolCallRefs: data.toolCallRefs ?? null,
			createdAt: data.createdAt,
		})
		.onConflictDoNothing({ target: tediRationaleRecords.id })
		.returning();
	if (inserted[0]) return { record: inserted[0], created: true };
	const existing = await getRationaleRecordById(db, data.id);
	if (!existing) {
		throw new Error(
			`Rationale idempotency conflict did not expose winning row: ${data.id}`,
		);
	}
	return { record: existing, created: false };
}

/**
 * Delete a rationale record by ID within its organization.
 * Returns true if a row was deleted, false if no row matched.
 */
export async function deleteRationaleRecord(
	db: DbClient,
	id: string,
	orgId: string,
): Promise<boolean> {
	const tediRationaleRecords = coreTable(db, schemaTediRationaleRecords);
	const results = await db
		.delete(tediRationaleRecords)
		.where(
			and(
				eq(tediRationaleRecords.id, id),
				eq(tediRationaleRecords.orgId, orgId),
			),
		)
		.returning({ id: tediRationaleRecords.id });
	return results.length > 0;
}

/** Auto-close abandoned pending decisions so they do not pollute retrieval. */
export async function closeStalePendingRationaleRecords(
	db: DbClient,
	days = 2,
): Promise<number> {
	const postgres = coreStore(db) === "postgres";
	const tediRationaleRecords = coreTable(db, schemaTediRationaleRecords);
	const results = await db
		.update(tediRationaleRecords)
		.set({
			outcomeStatus: "partial",
			outcome: sql`coalesce(${tediRationaleRecords.outcome}, 'Auto-closed by stale-rationale sweep - pending >48h with no outcome signal')`,
			completedAt: postgres
				? sql`coalesce(${tediRationaleRecords.completedAt}, to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))`
				: sql`coalesce(${tediRationaleRecords.completedAt}, CURRENT_TIMESTAMP)`,
		})
		.where(
			and(
				eq(tediRationaleRecords.outcomeStatus, "pending"),
				postgres
					? sql`${tediRationaleRecords.createdAt} < to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC' - make_interval(days => ${days}::int), 'YYYY-MM-DD HH24:MI:SS')`
					: sql`${tediRationaleRecords.createdAt} < datetime('now', ${`-${days} days`})`,
			),
		)
		.returning({ id: tediRationaleRecords.id });
	return results.length;
}

/**
 * Complete a rationale record with outcome.
 *
 * Proof-gated (WS1): a `success` claim without a span-checkable `proofRef`
 * is stored as `unverified`, never `success`. Enforced here so no write path
 * can bypass the gate.
 */
export async function completeRationaleRecord(
	db: DbClient,
	id: string,
	orgId: string,
	params: CompleteRationaleRecordParams,
): Promise<TediRationaleRecord | undefined> {
	const tediRationaleRecords = coreTable(db, schemaTediRationaleRecords);
	const resolvedStatus = resolveOutcomeStatusForProof(
		params.outcomeStatus,
		params.proofRef,
	);
	const results = await db
		.update(tediRationaleRecords)
		.set({
			outcome: params.outcome,
			outcomeStatus: resolvedStatus,
			proofRef: params.proofRef ?? null,
			completedAt: params.completedAt,
		})
		.where(
			and(
				eq(tediRationaleRecords.id, id),
				eq(tediRationaleRecords.orgId, orgId),
				params.pendingOnly
					? eq(tediRationaleRecords.outcomeStatus, "pending")
					: undefined,
			),
		)
		.returning();
	return results[0];
}
