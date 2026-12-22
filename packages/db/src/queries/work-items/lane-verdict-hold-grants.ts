import { and, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workItems as d1WorkItems } from "../../schema/work-items";

/** Admission adds one Attempt to the lane budget for each of these events. */
export const LANE_ATTEMPT_GRANTED = "lane.attempt_granted";

export const CHECK_VERDICT_HOLD_REASON =
	"The Check ended twice without a verdict. Requeue it, or let the review deadline complete low and medium risk Work.";

export function grantedCheckVerdictHold(
	db: DbQueryClient,
	newGrant?: { id: string; occurredAt: string },
) {
	const items = coreTable(db, d1WorkItems);
	return and(
		eq(items.disposition, "accepted"),
		eq(items.dispatchState, "held"),
		eq(jsonRead(db, items.metadata, ["reviewStep"]), "check"),
		eq(
			jsonRead(db, items.metadata, ["laneDispatch", "reason"]),
			CHECK_VERDICT_HOLD_REASON,
		),
		sql`EXISTS (
			SELECT 1 FROM work_events AS grant_event
			WHERE grant_event.org_id = ${items.orgId} AND grant_event.work_item_id = ${items.id}
			AND grant_event.event_type = ${LANE_ATTEMPT_GRANTED}
			AND grant_event.actor_type IN ('user', 'external_agent')
			${newGrant ? sql`AND grant_event.id = ${newGrant.id} AND grant_event.occurred_at = ${newGrant.occurredAt}` : sql.empty()}
			AND ${jsonRead(db, sql`grant_event.payload`, ["workItemVersion"], "number")} = ${items.version}
			AND grant_event.attempt_id = (
				SELECT latest.id FROM work_attempts AS latest
				WHERE latest.org_id = ${items.orgId} AND latest.work_item_id = ${items.id}
				ORDER BY latest.attempt_number DESC LIMIT 1
			)
		)`,
	);
}

export function buildReleaseGrantedCheckVerdictHold(
	db: DbQueryClient,
	orgId: string,
	workItemId: string,
	now: string,
	newGrantId?: string,
) {
	const items = coreTable(db, d1WorkItems);
	// A grant belongs to this Work version. Releasing the dispatch hold
	// preserves that version, just as a task failure grant does. The reason is
	// removed, not nulled: runners reject a plan whose reason is null and skip it.
	return db
		.update(items)
		.set({
			dispatchState: "ready",
			metadata:
				coreStore(db) === "postgres"
					? sql`coalesce(${items.metadata}, '{}'::jsonb) #- '{laneDispatch,reason}'`
					: sql`json_remove(coalesce(${items.metadata}, '{}'), '$.laneDispatch.reason')`,
			updatedAt: now,
		})
		.where(
			and(
				eq(items.orgId, orgId),
				eq(items.id, workItemId),
				grantedCheckVerdictHold(
					db,
					newGrantId ? { id: newGrantId, occurredAt: now } : undefined,
				),
			),
		)
		.returning({ id: items.id });
}
