import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, insertionSequence } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { skillRuns as d1SkillRuns } from "../../schema/cognitive";
import { osGadgetExecutions as d1OsGadgetExecutions } from "../../schema/os-gadget-executions";
import {
	osGadgetState as d1OsGadgetState,
	osGadgetStateMutations as d1OsGadgetStateMutations,
} from "../../schema/os-gadget-state";
import { osGadgets as d1OsGadgets } from "../../schema/os-gadgets";
import { osWorkspaces as d1OsWorkspaces } from "../../schema/os-workspaces";
import { getAffectedRows } from "../../utils/d1-result";
import type { GadgetStateFence, GadgetStateScope } from "./gadget-state";

export function scopeWhere(db: DbQueryClient, scope: GadgetStateScope) {
	const osGadgetState = coreTable(db, d1OsGadgetState);
	return and(
		eq(osGadgetState.organizationId, scope.organizationId),
		eq(osGadgetState.workspaceId, scope.workspaceId),
		eq(osGadgetState.gadgetId, scope.gadgetId),
	);
}

export function liveFence(db: DbQueryClient, p: GadgetStateFence) {
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const osGadgets = coreTable(db, d1OsGadgets);
	const osWorkspaces = coreTable(db, d1OsWorkspaces);
	const skillRuns = coreTable(db, d1SkillRuns);
	const allowed =
		coreStore(db) === "postgres"
			? sql`(${osGadgetExecutions.policyDecision}::jsonb -> 'allowed') IN ('true'::jsonb, '1'::jsonb)`
			: sql`json_extract(${osGadgetExecutions.policyDecision}, '$.allowed') = 1`;
	const capability =
		coreStore(db) === "postgres"
			? sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${osGadgetExecutions.grantedCapabilities}::jsonb) AS capability(value) WHERE capability.value = to_jsonb(${p.capability}::text))`
			: sql`EXISTS (SELECT 1 FROM json_each(${osGadgetExecutions.grantedCapabilities}) WHERE value = ${p.capability})`;
	return sql`EXISTS (SELECT 1 FROM ${osGadgetExecutions}
 JOIN ${osGadgets} ON ${osGadgets.id} = ${osGadgetExecutions.gadgetId} AND ${osGadgets.organizationId} = ${osGadgetExecutions.organizationId}
 JOIN ${osWorkspaces} ON ${osWorkspaces.id} = ${osGadgets.workspaceId} AND ${osWorkspaces.organizationId} = ${osGadgets.organizationId}
 JOIN ${skillRuns} ON ${skillRuns.id} = ${osGadgetExecutions.runId} AND ${skillRuns.organizationId} = ${osGadgetExecutions.organizationId}
 WHERE ${osGadgetExecutions.id} = ${p.executionId} AND ${osGadgetExecutions.organizationId} = ${p.organizationId}
 AND ${osGadgetExecutions.workspaceId} = ${p.workspaceId} AND ${osGadgetExecutions.gadgetId} = ${p.gadgetId}
 AND ${osGadgetExecutions.revisionId} = ${p.revisionId} AND ${osGadgets.currentRevisionId} = ${p.revisionId}
 AND ${osGadgetExecutions.tediId} = ${p.tediId} AND ${skillRuns.tediId} = ${p.tediId}
 AND ${osGadgetExecutions.executionEpoch} = ${p.executionEpoch} AND ${skillRuns.executionEpoch} = ${p.executionEpoch}
 AND ${osGadgetExecutions.status} = 'running' AND ${skillRuns.status} = 'running'
 AND ${skillRuns.workflowRetiredAt} IS NULL AND ${skillRuns.restartRequestedAt} IS NULL
 AND ${skillRuns.runtimeEnvironment} = ${p.runtimeEnvironment} AND ${osGadgetExecutions.runtimeEnvironment} = ${p.runtimeEnvironment}
 AND ${osGadgets.status} = 'active' AND ${osWorkspaces.status} = 'active'
  AND ${allowed} AND ${capability})`;
}

/** Read the exact linked runtime ledger for service-layer identity validation. */
export async function hasLiveGadgetStateFence(
	db: DbQueryClient,
	p: GadgetStateFence,
): Promise<boolean> {
	const osGadgets = coreTable(db, d1OsGadgets);
	const [row] = await db
		.select({ id: osGadgets.id })
		.from(osGadgets)
		.where(and(eq(osGadgets.id, p.gadgetId), liveFence(db, p)))
		.limit(1);
	return Boolean(row);
}

const GADGET_STATE_RECEIPT_RETENTION_MS = 30 * 86_400_000;
export const GADGET_STATE_RECEIPT_PRUNE_BATCH_SIZE = 250;

/** Delete one batch of expired settled receipts, leaving state and tombstones intact. */
export async function pruneGadgetStateMutationReceipts(
	db: DbQueryClient,
	now: Date,
): Promise<number> {
	const receipts = coreTable(db, d1OsGadgetStateMutations);
	const cutoff = new Date(
		now.getTime() - GADGET_STATE_RECEIPT_RETENTION_MS,
	).toISOString();
	const expired = and(
		lt(receipts.createdAt, cutoff),
		inArray(receipts.status, ["applied", "conflict"]),
	);
	if (coreStore(db) === "d1") {
		// SQLite can seek directly to each selected rowid instead of scanning
		// the expired range again to evaluate a composite-key IN predicate.
		const rowid = insertionSequence(db, receipts);
		const oldest = db
			.select({ rowid })
			.from(receipts)
			.where(expired)
			.orderBy(asc(receipts.createdAt))
			.limit(GADGET_STATE_RECEIPT_PRUNE_BATCH_SIZE);
		return getAffectedRows(
			await db.delete(receipts).where(sql`${rowid} IN (${oldest})`),
		);
	}
	const oldest = db
		.select({
			organizationId: receipts.organizationId,
			gadgetId: receipts.gadgetId,
			idempotencyKey: receipts.idempotencyKey,
		})
		.from(receipts)
		.where(expired)
		.orderBy(asc(receipts.createdAt))
		.limit(GADGET_STATE_RECEIPT_PRUNE_BATCH_SIZE);
	const deleted = await db
		.delete(receipts)
		.where(
			and(
				// Recheck eligibility if another sweep and a retry reused this key.
				expired,
				sql`(${receipts.organizationId}, ${receipts.gadgetId}, ${receipts.idempotencyKey}) IN (${oldest})`,
			),
		)
		.returning({ key: receipts.idempotencyKey });
	return deleted.length;
}
