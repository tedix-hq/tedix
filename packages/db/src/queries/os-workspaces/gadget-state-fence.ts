import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { GadgetStateFence, GadgetStateScope } from "./gadget-state";
import {
	osGadgetExecutions,
	osGadgetState,
	osGadgetStateMutations,
	osGadgets,
} from "../../schema-pg/tables/os-apps";
import { skillRuns } from "../../schema-pg/tables/skills";
import { osWorkspaces } from "../../schema-pg/tables/workspaces";

export function scopeWhere(scope: GadgetStateScope) {
	return and(
		eq(osGadgetState.organizationId, scope.organizationId),
		eq(osGadgetState.workspaceId, scope.workspaceId),
		eq(osGadgetState.gadgetId, scope.gadgetId),
	);
}

export function liveFence(p: GadgetStateFence) {
	const allowed = sql`(${osGadgetExecutions.policyDecision}::jsonb -> 'allowed') IN ('true'::jsonb, '1'::jsonb)`;
	const capability = sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${osGadgetExecutions.grantedCapabilities}::jsonb) AS capability(value) WHERE capability.value = to_jsonb(${p.capability}::text))`;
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
	const [row] = await db
		.select({ id: osGadgets.id })
		.from(osGadgets)
		.where(and(eq(osGadgets.id, p.gadgetId), liveFence(p)))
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
	const cutoff = new Date(
		now.getTime() - GADGET_STATE_RECEIPT_RETENTION_MS,
	).toISOString();
	const expired = and(
		lt(osGadgetStateMutations.createdAt, cutoff),
		inArray(osGadgetStateMutations.status, ["applied", "conflict"]),
	);
	const oldest = db
		.select({
			organizationId: osGadgetStateMutations.organizationId,
			gadgetId: osGadgetStateMutations.gadgetId,
			idempotencyKey: osGadgetStateMutations.idempotencyKey,
		})
		.from(osGadgetStateMutations)
		.where(expired)
		.orderBy(asc(osGadgetStateMutations.createdAt))
		.limit(GADGET_STATE_RECEIPT_PRUNE_BATCH_SIZE);
	const deleted = await db
		.delete(osGadgetStateMutations)
		.where(
			and(
				// Recheck eligibility if another sweep and a retry reused this key.
				expired,
				sql`(${osGadgetStateMutations.organizationId}, ${osGadgetStateMutations.gadgetId}, ${osGadgetStateMutations.idempotencyKey}) IN (${oldest})`,
			),
		)
		.returning({ key: osGadgetStateMutations.idempotencyKey });
	return deleted.length;
}
