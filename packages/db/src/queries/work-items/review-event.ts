import { and, eq, sql, type SQL } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonParameter } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkAttempt,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	type WorkItem,
	workItems as d1WorkItems,
} from "../../schema/work-items";

export function reviewEvent(
	db: DbQueryClient,
	params: {
		item: WorkItem;
		attempt?: WorkAttempt;
		reviewedAttemptId?: string | null;
		actorId?: string;
		/** Recorded by Tedix itself, not by a person or an Attempt. */
		system?: true;
		event: string;
		at: string;
		after: SQL;
		payload: Record<string, JsonValue>;
		changesItem?: false | "matched";
	},
) {
	const items = coreTable(db, d1WorkItems);
	const events = coreTable(db, d1WorkEvents);
	const attempts = coreTable(db, d1WorkAttempts);
	const { item, attempt, event, at, after, payload } = params;
	const payloadJson = jsonParameter(db, {
		...payload,
		projectId: item.projectId,
		sourceAttemptId: attempt?.id ?? null,
		workItemVersion: item.version + (params.changesItem === false ? 0 : 1),
	});
	const eventPayload =
		params.changesItem !== "matched"
			? payloadJson
			: coreStore(db) === "postgres"
				? sql`(${payloadJson} || jsonb_build_object('workItemVersion', ${items.version}))`
				: sql`json_set(${payloadJson}, '$.workItemVersion', ${items.version})`;
	// drizzle renders an undefined value as nothing, which is a syntax error.
	const actorId = attempt?.executorId ?? params.actorId;
	if (!actorId) throw new Error(`${event} needs an Attempt or an actorId`);
	const executor = attempt?.executorType;
	const actorType = params.system
		? "system"
		: executor === "human" || !executor
			? "user"
			: executor === "organization"
				? "system"
				: executor;
	return db
		.insert(
			events,
			"id",
			"orgId",
			"workItemId",
			"attemptId",
			"actorType",
			"actorId",
			"actorSessionId",
			"eventType",
			"occurredAt",
			"payload",
		)
		.select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("id"),
					orgId: items.orgId,
					workItemId: items.id,
					attemptId: (params.reviewedAttemptId
						? sql<string | null>`(SELECT reviewed.id FROM ${attempts} reviewed
								WHERE reviewed.id = ${params.reviewedAttemptId}
									AND reviewed.org_id = ${item.orgId} AND reviewed.work_item_id = ${item.id})`
						: sql<null>`NULL`
					).as("attempt_id"),
					actorType: sql<typeof actorType>`${actorType}`.as("actor_type"),
					actorId: sql<string>`${actorId}`.as("actor_id"),
					actorSessionId: sql<
						string | null
					>`${attempt?.executorSessionId ?? null}`.as("actor_session_id"),
					eventType: sql<string>`${event}`.as("event_type"),
					occurredAt: sql<string>`${at}`.as("occurred_at"),
					payload: sql<Record<string, JsonValue>>`${eventPayload}`.as(
						"payload",
					),
				})
				.from(items)
				.where(
					and(
						eq(items.orgId, item.orgId),
						eq(items.id, item.id),
						params.changesItem !== undefined
							? undefined
							: eq(items.version, item.version + 1),
						after,
					),
				),
		);
}
