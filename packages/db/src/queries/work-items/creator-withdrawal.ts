import { and, eq, isNull, sql } from "drizzle-orm";
import {
	workAttempts,
	workEvents,
	workItemComments,
	workItemRelations,
	workItems,
} from "../../schema-pg/tables/work";
import type { DbQueryClient } from "../../query-client";
import { workItemStoredColumns, type WorkItem } from "../../schema/work-items";
import {
	getScopedWorkItem,
	selectedStoredColumns,
	WorkFactoryError,
	type WorkActor,
} from "./factory-state";
import { normalizeWorkItemRow } from "./normalization";
import { lifecycleEventInsert } from "./work-item-lifecycle-statements";

/** Repeat eligibility in the cancellation UPDATE, not just in the router. */
export function creatorWithdrawalGuard(
	orgId: string,
	workItemId: string,
	actor: WorkActor,
	disposition: "proposed" | "cancelled" = "proposed",
) {
	return and(
		eq(workItems.disposition, disposition),
		isNull(workItems.acceptedAt),
		sql`EXISTS (SELECT 1 FROM ${workEvents} creator WHERE creator.org_id = ${orgId} AND creator.work_item_id = ${workItemId} AND creator.event_type = 'work.created' AND creator.actor_type = ${actor.type} AND creator.actor_id = ${actor.id})`,
		sql`NOT EXISTS (SELECT 1 FROM ${workEvents} history WHERE history.org_id = ${orgId} AND history.work_item_id = ${workItemId} AND history.event_type IN ('work.accepted', 'attempt.started'))`,
		sql`NOT EXISTS (SELECT 1 FROM ${workAttempts} attempt WHERE attempt.org_id = ${orgId} AND attempt.work_item_id = ${workItemId})`,
		sql`NOT EXISTS (SELECT 1 FROM ${workItemComments} comment WHERE comment.org_id = ${orgId} AND comment.work_item_id = ${workItemId} AND comment.author_type NOT IN ('system', 'imported') AND (comment.author_type <> ${actor.type} OR comment.author_id IS DISTINCT FROM ${actor.id}))`,
		sql`NOT EXISTS (SELECT 1 FROM ${workItems} dependent WHERE dependent.org_id = ${orgId} AND dependent.disposition = 'accepted' AND (dependent.parent_work_item_id = ${workItemId} OR EXISTS (SELECT 1 FROM ${workItemRelations} relation WHERE relation.org_id = ${orgId} AND relation.relation_type = 'blocks' AND relation.from_work_item_id = ${workItemId} AND relation.to_work_item_id = dependent.id)))`,
	);
}

export async function canWithdrawProposal(
	db: DbQueryClient,
	orgId: string,
	workItemId: string,
	actor: WorkActor,
): Promise<boolean> {
	const rows = await db
		.select({ id: workItems.id })
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, orgId),
				eq(workItems.id, workItemId),
				creatorWithdrawalGuard(orgId, workItemId, actor),
			),
		)
		.limit(1);
	return rows.length === 1;
}

/** The owner/admin router supplies a human actor; metadata cannot grant restoration. */
export async function restoreCreatorWithdrawnProposal(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		actor: WorkActor;
		expectedWorkItemVersion: number;
		at?: string;
	},
): Promise<WorkItem> {
	if (params.actor.type !== "user")
		throw new WorkFactoryError(
			"INVALID_INPUT",
			"Only an organization owner or admin can restore a withdrawn proposal",
		);
	const prior = await getScopedWorkItem(db, params.orgId, params.workItemId);
	const at = params.at ?? new Date().toISOString();
	const version = params.expectedWorkItemVersion;
	const update = db
		.update(workItems)
		.set({
			disposition: "proposed",
			cancelledAt: null,
			updatedAt: at,
			version: sql`${workItems.version} + 1`,
		})
		.where(
			and(
				eq(workItems.orgId, params.orgId),
				eq(workItems.id, params.workItemId),
				eq(workItems.version, version),
				eq(workItems.disposition, "cancelled"),
				sql`EXISTS (SELECT 1 FROM ${workEvents} withdrawal WHERE withdrawal.org_id = ${params.orgId} AND withdrawal.work_item_id = ${params.workItemId} AND withdrawal.event_type = 'work.cancelled' AND withdrawal.payload->'withdrawnByCreator' = 'true'::jsonb AND withdrawal.sequence = (SELECT MAX(decision.sequence) FROM ${workEvents} decision WHERE decision.org_id = ${params.orgId} AND decision.work_item_id = ${params.workItemId} AND decision.event_type IN ('work.accepted', 'work.cancelled', 'work.proposal_restored', 'work.proposal_reversed')))`,
			),
		)
		.returning(selectedStoredColumns(workItems, workItemStoredColumns));
	const event = lifecycleEventInsert(db, {
		orgId: params.orgId,
		workItemId: params.workItemId,
		disposition: "proposed",
		expectedVersion: version + 1,
		eventType: "work.proposal_restored",
		actor: params.actor,
		occurredAt: at,
		payload: { withdrawnVersion: version },
		// Tie the event to this mutation, not merely another writer's version.
		after: eq(workItems.updatedAt, at),
	});
	const [rows] = await db.batch([update, event]);
	if (!rows[0])
		throw new WorkFactoryError(
			"NOT_READY",
			`Only a creator-withdrawn proposal at the expected version can be restored; current version ${prior.version}, expected ${version}`,
		);
	return normalizeWorkItemRow(rows[0]);
}
