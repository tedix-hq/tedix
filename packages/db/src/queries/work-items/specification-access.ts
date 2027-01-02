import { workEvents, workItems } from "../../schema-pg/tables/work";
import {
	and,
	desc,
	eq,
	exists,
	inArray,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { WorkActorType } from "../../schema/work-item-enums";
import { getMemberAccessByUserId } from "../member-reads";

/** A person's original Work, still assigned to this tedi and never edited by another actor. */
export async function workItemAllowsCreatorSignIn(
	db: DbQueryClient,
	input: { orgId: string; workItemId: string; tediId: string; subject: string },
): Promise<boolean> {
	const member = await getMemberAccessByUserId(db, input.orgId, input.subject);
	if (!member?.userId || member.status !== "active" || member.kind !== "human")
		return false;
	const events = () => db.select({ id: workEvents.id }).from(workEvents);
	const onWork = and(
		eq(workEvents.orgId, input.orgId),
		eq(workEvents.workItemId, input.workItemId),
	);
	const byPerson = and(
		eq(workEvents.actorType, "user"),
		inArray(workEvents.actorId, [input.subject, member.userId]),
	);
	const [work] = await db
		.select({ id: workItems.id })
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, input.orgId),
				eq(workItems.id, input.workItemId),
				eq(workItems.executorType, "tedi"),
				eq(workItems.executorId, input.tediId),
				eq(workItems.disposition, "accepted"),
				exists(
					events().where(
						and(onWork, byPerson, eq(workEvents.eventType, "work.created")),
					),
				),
				exists(
					events().where(
						and(
							onWork,
							byPerson,
							inArray(workEvents.eventType, ["work.created", "work.assigned"]),
							sql`${workEvents.payload}->'executor'->>'type' = 'tedi'`,
							sql`${workEvents.payload}->'executor'->>'id' = ${input.tediId}`,
						),
					),
				),
				notExists(
					events().where(
						and(
							onWork,
							inArray(workEvents.eventType, [
								"work.specification_updated",
								"work.assigned",
							]),
							sql`not (${byPerson})`,
						),
					),
				),
			),
		)
		.limit(1);
	return Boolean(work);
}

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
