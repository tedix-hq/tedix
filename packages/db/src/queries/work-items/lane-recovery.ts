import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	jsonParameter,
	jsonRead,
	jsonType,
	jsonWrite,
} from "../../core-store/dialect";
import { noteWorkItemChange } from "../../core-store/work-change";
import {
	workAttempts as d1WorkAttempts,
	workEvents as d1WorkEvents,
	workItemComments as d1WorkItemComments,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import { workInteractions as d1WorkInteractions } from "../../schema/work-factory";
import {
	laneLatestTaskFailure,
	laneRetryGrants,
	workAttemptLimitAvailable,
} from "./attempt-limit";
import {
	buildReleaseGrantedCheckVerdictHold,
	grantedCheckVerdictHold,
	LANE_ATTEMPT_GRANTED,
	laneFailureQuestionId,
} from "./lane-attempt-grants";

/** Source written on the grant and on the question, so each can be told apart. */
const LANE_REROUTE_SOURCE = "lane-failure-reroute";
const LANE_FAILURE_QUESTION_SOURCE = "lane-failure-limit";

/** A plan hold with no reason and no activity for this long releases itself. */
const REASONLESS_PLAN_HOLD_MS = 24 * 3_600_000;

const PER_TICK = 25;

/**
 * Lane Work that reached its failure limit or sits behind a plan hold nobody
 * explained must not wait for a hand edit.
 *
 * - Low and medium risk Work that used up its task failures gets one more run
 *   on this Work version. The runner's routing model (Clef) picks the route for
 *   that run and writes its reason on the Work.
 * - If that run also fails, one plain question goes to the Work's owner
 *   instead of a silent hold.
 * - A dispatch-plan hold with no reason and no activity for 24 hours is
 *   released.
 */
export async function recoverStuckLaneWork(
	db: DbQueryClient,
	now: string,
	limit = PER_TICK,
) {
	const rerouted = await rerouteAfterFailureLimit(db, now, limit);
	const asked = await askAfterSecondFailure(db, now, limit);
	const released = await releaseReasonlessPlanHolds(db, now, limit);
	const checksReleased = await releasePreviouslyGrantedChecks(db, now, limit);
	return {
		laneRerouted: rerouted,
		laneFailureQuestions: asked,
		lanePlanHoldsReleased: released,
		laneCheckHoldsReleased: checksReleased,
	};
}

// Recover grants written before grantLaneAttempt released the Check itself.
async function releasePreviouslyGrantedChecks(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	const items = coreTable(db, d1WorkItems);
	const rows = await db
		.select({ orgId: items.orgId, id: items.id })
		.from(items)
		// Generated Checks always have a deadline. Use its index to skip
		// Work without one and visit the oldest Checks first.
		.where(and(isNotNull(items.deadline), grantedCheckVerdictHold(db)))
		.orderBy(asc(items.deadline), asc(items.id))
		.limit(limit);
	let released = 0;
	for (const row of rows) {
		const [check] = await buildReleaseGrantedCheckVerdictHold(
			db,
			row.orgId,
			row.id,
			now,
		);
		if (!check) continue;
		noteWorkItemChange(row.orgId, row.id);
		released++;
	}
	return released;
}

function exhaustedLaneWork(db: DbQueryClient, now: string) {
	const items = coreTable(db, d1WorkItems);
	return and(
		eq(items.disposition, "accepted"),
		eq(items.executorType, "external_agent"),
		sql`${items.dispatchState} IS NOT NULL AND ${items.dispatchState} <> 'held'`,
		sql`${items.riskLevel} IN ('low', 'medium')`,
		sql`${jsonType(db, items.metadata, ["factoryCycle"])} IS NULL`,
		sql`NOT ${workAttemptLimitAvailable(db)}`,
		sql`NOT EXISTS (SELECT 1 FROM work_attempts AS live
			WHERE live.org_id = ${items.orgId} AND live.work_item_id = ${items.id}
			AND live.outcome IS NULL AND live.expires_at > ${now})`,
	);
}

async function rerouteAfterFailureLimit(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const events = coreTable(db, d1WorkEvents);
	const comments = coreTable(db, d1WorkItemComments);
	const rows = await db
		.select({
			orgId: items.orgId,
			id: items.id,
			version: items.version,
			executorId: items.executorId,
			failureId: laneLatestTaskFailure(db).as("reroute_failure_id"),
		})
		.from(items)
		.where(and(exhaustedLaneWork(db, now), sql`${laneRetryGrants(db)} = 0`))
		.orderBy(asc(items.id))
		.limit(limit);
	let done = 0;
	for (const row of rows) {
		if (!row.failureId) continue;
		const eventId = crypto.randomUUID();
		const reason = `Failure limit reached on ${row.executorId ?? "the assigned tool"}. Tedix allows one more run, and Clef picks the route for it (it posts the route and why on this Work).`;
		const [granted] = await db.batch([
			db
				.insert(events)
				.select(
					db
						.select({
							id: sql<string>`${eventId}`.as("id"),
							orgId: attempts.orgId,
							workItemId: attempts.workItemId,
							attemptId: sql<string>`${attempts.id}`.as("attempt_id"),
							eventType: sql<string>`${LANE_ATTEMPT_GRANTED}`.as("event_type"),
							actorType: sql<string>`'system'`.as("actor_type"),
							actorId: sql<string>`'tedix'`.as("actor_id"),
							payload: sql<string>`${jsonParameter(db, {
								reason,
								source: LANE_REROUTE_SOURCE,
								workItemVersion: row.version,
							})}`.as("payload"),
							occurredAt: sql<string>`${now}`.as("occurred_at"),
						})
						.from(attempts)
						.innerJoin(
							items,
							and(
								eq(items.orgId, attempts.orgId),
								eq(items.id, attempts.workItemId),
							),
						)
						.where(
							and(
								eq(attempts.orgId, row.orgId),
								eq(attempts.id, row.failureId),
								eq(items.version, row.version),
								sql`NOT EXISTS (SELECT 1 FROM work_events e WHERE e.org_id = ${row.orgId} AND e.attempt_id = ${row.failureId} AND e.event_type = ${LANE_ATTEMPT_GRANTED})`,
								sql`${laneRetryGrants(db)} = 0`,
							),
						),
				)
				.returning({ id: events.id }),
			db.insert(comments).select(
				db
					.select({
						id: sql<string>`${crypto.randomUUID()}`.as("id"),
						orgId: items.orgId,
						workItemId: items.id,
						authorType: sql<string>`'system'`.as("author_type"),
						authorId: sql<string>`'lane-dispatch'`.as("author_id"),
						body: sql<string>`${reason}`.as("body"),
						metadata: sql<Record<string, never>>`'{}'`.as("metadata"),
						createdAt: sql<string>`${now}`.as("created_at"),
					})
					.from(items)
					.where(
						and(
							eq(items.orgId, row.orgId),
							eq(items.id, row.id),
							sql`EXISTS (SELECT 1 FROM work_events e WHERE e.org_id = ${row.orgId} AND e.id = ${eventId})`,
						),
					),
			),
		]);
		if (granted.length) {
			done++;
			noteWorkItemChange(row.orgId, row.id);
		}
	}
	return done;
}

async function askAfterSecondFailure(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	const items = coreTable(db, d1WorkItems);
	const interactions = coreTable(db, d1WorkInteractions);
	const rows = await db
		.select({
			orgId: items.orgId,
			id: items.id,
			version: items.version,
			title: items.title,
		})
		.from(items)
		.where(
			and(
				exhaustedLaneWork(db, now),
				sql`${laneRetryGrants(db)} >= 1`,
				sql`${items.accountableOwnerType} IN ('user', 'tedi') AND ${items.accountableOwnerId} IS NOT NULL`,
			),
		)
		.orderBy(asc(items.id))
		.limit(limit);
	let done = 0;
	for (const row of rows) {
		const [created] = await db
			.insert(interactions)
			.select(
				db
					.select({
						// One question per Work version, however often this runs.
						id: sql<string>`${laneFailureQuestionId(row.id, row.version)}`.as(
							"id",
						),
						orgId: items.orgId,
						workItemId: sql<string>`${items.id}`.as("work_item_id"),
						projectId: items.projectId,
						kind: sql<"question">`'question'`.as("kind"),
						subject:
							sql<string>`${`Work keeps failing: ${row.title}`.slice(0, 200)}`.as(
								"subject",
							),
						prompt:
							sql<string>`'This Work failed again after Tedix tried it on another tool. Should Tedix try it once more as it is, should its description change first, or should it be cancelled?'`.as(
								"prompt",
							),
						creatorType: sql<"system">`'system'`.as("creator_type"),
						creatorId: sql<string>`'tedix'`.as("creator_id"),
						targetType: sql<"user" | "tedi">`${items.accountableOwnerType}`.as(
							"target_type",
						),
						targetId: sql<string>`${items.accountableOwnerId}`.as("target_id"),
						createdAt: sql<string>`${now}`.as("created_at"),
						metadata: sql<string>`${jsonParameter(db, {
							source: LANE_FAILURE_QUESTION_SOURCE,
							evidenceRefs: [`/work/items/${row.id}`],
						})}`.as("metadata"),
					})
					.from(items)
					.where(
						and(
							eq(items.orgId, row.orgId),
							eq(items.id, row.id),
							eq(items.version, row.version),
							// An owner may have granted a retry since the sweep found this row.
							exhaustedLaneWork(db, now),
							sql`${items.accountableOwnerType} IN ('user', 'tedi') AND ${items.accountableOwnerId} IS NOT NULL`,
						),
					),
			)
			.onConflictDoNothing()
			.returning({ id: interactions.id });
		if (created) {
			done++;
			noteWorkItemChange(row.orgId, row.id);
		}
	}
	return done;
}

async function releaseReasonlessPlanHolds(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	const items = coreTable(db, d1WorkItems);
	const events = coreTable(db, d1WorkEvents);
	const comments = coreTable(db, d1WorkItemComments);
	const cutoff = new Date(
		Date.parse(now) - REASONLESS_PLAN_HOLD_MS,
	).toISOString();
	const reason = jsonRead(db, items.metadata, ["laneDispatch", "reason"]);
	const held = and(
		eq(items.disposition, "accepted"),
		eq(items.dispatchState, "held"),
		eq(items.executorType, "external_agent"),
		sql`${items.riskLevel} IN ('low', 'medium')`,
		sql`${items.handedInAt} IS NULL AND ${items.reviewWorkItemId} IS NULL`,
		sql`coalesce(trim(${reason}), '') = ''`,
		sql`coalesce(${items.updatedAt}, ${items.createdAt}) <= ${cutoff}`,
		sql`NOT EXISTS (SELECT 1 FROM work_events e WHERE e.org_id = ${items.orgId} AND e.work_item_id = ${items.id} AND e.occurred_at > ${cutoff})`,
		sql`NOT EXISTS (SELECT 1 FROM work_item_comments c WHERE c.org_id = ${items.orgId} AND c.work_item_id = ${items.id} AND c.created_at > ${cutoff})`,
		sql`NOT EXISTS (SELECT 1 FROM work_attempts a WHERE a.org_id = ${items.orgId} AND a.work_item_id = ${items.id} AND (a.outcome IS NULL OR a.finished_at > ${cutoff}))`,
		sql`NOT EXISTS (SELECT 1 FROM work_interactions i WHERE i.org_id = ${items.orgId} AND i.work_item_id = ${items.id} AND i.status = 'open')`,
	);
	const rows = await db
		.select({ orgId: items.orgId, id: items.id, version: items.version })
		.from(items)
		.where(held)
		.orderBy(asc(items.id))
		.limit(limit);
	let done = 0;
	const body =
		"Released a dispatch-plan hold that had no reason and no activity for 24 hours. The Work can be started again.";
	for (const row of rows) {
		const [released] = await db.batch([
			db
				.update(items)
				.set({
					dispatchState: "ready",
					metadata: jsonWrite(db, items.metadata, ["laneDispatch"], null),
					updatedAt: now,
				})
				.where(and(held, eq(items.orgId, row.orgId), eq(items.id, row.id)))
				.returning({ id: items.id }),
			db.insert(events).select(
				db
					.select({
						id: sql<string>`${crypto.randomUUID()}`.as("id"),
						orgId: items.orgId,
						workItemId: items.id,
						attemptId: sql<null>`NULL`.as("attempt_id"),
						eventType: sql<string>`'lane.plan_hold_released'`.as("event_type"),
						actorType: sql<string>`'system'`.as("actor_type"),
						actorId: sql<string>`'tedix'`.as("actor_id"),
						payload:
							sql<string>`${jsonParameter(db, { reason: body, workItemVersion: row.version })}`.as(
								"payload",
							),
						occurredAt: sql<string>`${now}`.as("occurred_at"),
					})
					.from(items)
					.where(
						and(
							eq(items.orgId, row.orgId),
							eq(items.id, row.id),
							eq(items.dispatchState, "ready"),
							eq(items.updatedAt, now),
						),
					),
			),
			db.insert(comments).select(
				db
					.select({
						id: sql<string>`${crypto.randomUUID()}`.as("id"),
						orgId: items.orgId,
						workItemId: items.id,
						authorType: sql<string>`'system'`.as("author_type"),
						authorId: sql<string>`'lane-dispatch'`.as("author_id"),
						body: sql<string>`${body}`.as("body"),
						metadata: sql<Record<string, never>>`'{}'`.as("metadata"),
						createdAt: sql<string>`${now}`.as("created_at"),
					})
					.from(items)
					.where(
						and(
							eq(items.orgId, row.orgId),
							eq(items.id, row.id),
							eq(items.dispatchState, "ready"),
							eq(items.updatedAt, now),
						),
					),
			),
		]);
		if (released.length) {
			done++;
			noteWorkItemChange(row.orgId, row.id);
		}
	}
	return done;
}
