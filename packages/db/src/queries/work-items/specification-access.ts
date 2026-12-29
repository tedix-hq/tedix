import { workEvents } from "../../schema-pg/tables/work";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { WorkActorType } from "../../schema/work-item-enums";

/** Creation authority comes from the append-only server ledger, not provenance. */
export async function workItemCreatedByActor(
	db: DbQueryClient,
	input: {
		orgId: string;
		workItemId: string;
		actor: { type: WorkActorType; id: string };
	},
): Promise<boolean> {
	const rows = await db
		.select({ id: workEvents.id })
		.from(workEvents)
		.where(
			and(
				eq(workEvents.orgId, input.orgId),
				eq(workEvents.workItemId, input.workItemId),
				eq(workEvents.eventType, "work.created"),
				eq(workEvents.actorType, input.actor.type),
				eq(workEvents.actorId, input.actor.id),
			),
		)
		.limit(1);
	return rows.length === 1;
}

export async function isWorkItemCreator(
	db: DbQueryClient,
	input: {
		orgId: string;
		workItemId: string;
		userId: string;
	},
): Promise<boolean> {
	return workItemCreatedByActor(db, {
		orgId: input.orgId,
		workItemId: input.workItemId,
		actor: { type: "user", id: input.userId },
	});
}

/** The person who last gave this task to somebody, unless that was `exceptUserId`. */
export async function taskGiver(
	db: DbQueryClient,
	input: {
		orgId: string;
		workItemId: string;
		exceptUserId: string;
		/** Who made it repeat: nobody hands over the later copies. */
		repeatsSetBy?: unknown;
	},
): Promise<string | null> {
	const [given] = await db
		.select({ actorId: workEvents.actorId })
		.from(workEvents)
		.where(
			and(
				eq(workEvents.orgId, input.orgId),
				eq(workEvents.workItemId, input.workItemId),
				eq(workEvents.actorType, "user"),
				or(
					inArray(workEvents.eventType, [
						"work.created",
						"work.accepted",
						"work.assigned",
					]),
					and(
						eq(workEvents.eventType, "work.specification_updated"),
						sql`${workEvents.payload}->'changedFields' @> '["accountableOwnerId"]'::jsonb`,
					),
				),
			),
		)
		.orderBy(desc(workEvents.sequence))
		.limit(1);
	const giver =
		given?.actorId ??
		(typeof input.repeatsSetBy === "string" ? input.repeatsSetBy : null);
	return giver !== input.exceptUserId ? giver : null;
}
