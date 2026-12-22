import {
	and,
	asc,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	notExists,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { jsonParameter, jsonType } from "../../core-store/dialect";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { organizationMembers as d1OrganizationMembers } from "../../schema/organization-members";
import { workInteractions as d1WorkInteractions } from "../../schema/work-interactions";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	workItemComments as d1WorkItemComments,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import {
	laneLatestTaskFailure,
	laneRetryGrants,
	workAttemptLimitAvailable,
} from "./attempt-limit";
import {
	LANE_FAILURE_DECISION_SOURCE,
	laneFailureDecisionId,
	laneFailureRetry,
	staleLaneFailureDecision,
} from "./lane-failure-decisions";
import { LANE_ATTEMPT_GRANTED } from "./lane-verdict-hold-grants";

/** Source written on the grant and on the question, so each can be told apart. */
const LANE_REROUTE_SOURCE = "lane-failure-reroute";

function exhaustedLaneWork(db: DbQueryClient, now: string) {
	const items = coreTable(db, d1WorkItems);
	const live = alias(coreTable(db, d1WorkAttempts), "live");
	return and(
		eq(items.disposition, "accepted"),
		eq(items.executorType, "external_agent"),
		sql`${items.dispatchState} IS NOT NULL AND ${items.dispatchState} <> 'held'`,
		sql`${items.riskLevel} IN ('low', 'medium')`,
		sql`${jsonType(db, items.metadata, ["factoryCycle"])} IS NULL`,
		sql`NOT ${workAttemptLimitAvailable(db)}`,
		notExists(
			db
				.select({ one: sql`1` })
				.from(live)
				.where(
					and(
						eq(live.orgId, items.orgId),
						eq(live.workItemId, items.id),
						isNull(live.outcome),
						gt(live.expiresAt, now),
					),
				),
		),
	);
}

export async function rerouteAfterFailureLimit(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const events = coreTable(db, d1WorkEvents);
	const existingEvent = alias(events, "e");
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
								notExists(
									db
										.select({ one: sql`1` })
										.from(existingEvent)
										.where(
											and(
												eq(existingEvent.orgId, row.orgId),
												eq(existingEvent.attemptId, row.failureId),
												eq(existingEvent.eventType, LANE_ATTEMPT_GRANTED),
											),
										),
								),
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
							exists(
								db
									.select({ one: sql`1` })
									.from(existingEvent)
									.where(
										and(
											eq(existingEvent.orgId, row.orgId),
											eq(existingEvent.id, eventId),
										),
									),
							),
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

export async function closeStaleLaneFailureDecisions(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	const interactions = coreTable(db, d1WorkInteractions);
	const stale = and(
		eq(interactions.status, "open"),
		staleLaneFailureDecision(db, now),
	);
	const closed = await db
		.update(interactions)
		.set({
			status: "cancelled",
			cancelledAt: now,
			resolutionFence: crypto.randomUUID(),
			version: sql`${interactions.version} + 1`,
		})
		.where(
			and(
				stale,
				// bound-params: SQL subquery returns IDs without binding a parameter per row.
				inArray(
					interactions.id,
					db
						.select({ id: interactions.id })
						.from(interactions)
						.where(stale)
						.orderBy(asc(interactions.orgId), asc(interactions.createdAt))
						.limit(limit),
				),
			),
		)
		.returning({
			orgId: interactions.orgId,
			workItemId: interactions.workItemId,
		});
	for (const row of closed) noteWorkItemChange(row.orgId, row.workItemId);
}

export async function askLaneFailureDecision(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const interactions = coreTable(db, d1WorkInteractions);
	const existing = alias(interactions, "existing");
	const owner = alias(coreTable(db, d1OrganizationMembers), "owner");
	const failedAttempt = and(
		eq(items.orgId, attempts.orgId),
		eq(items.id, attempts.workItemId),
	);
	const eligible = and(
		laneFailureRetry(db, now),
		eq(items.accountableOwnerType, "user"),
		exists(
			db
				.select({ one: sql`1` })
				.from(owner)
				.where(
					and(
						eq(owner.organizationId, items.orgId),
						eq(owner.userId, items.accountableOwnerId),
						eq(owner.status, "active").inlineParams(),
						eq(owner.kind, "human").inlineParams(),
					),
				),
		),
	);
	const decisionId = sql`'lane-failure-decision:' || ${items.id} || ':' || ${items.version}`;
	const needsDecision = notExists(
		db
			.select({ one: sql`1` })
			.from(existing)
			.where(eq(existing.id, decisionId)),
	);
	const rows = await db
		.select({
			orgId: items.orgId,
			id: items.id,
			version: items.version,
			title: items.title,
			attemptId: sql<string>`${attempts.id}`.as("retry_attempt_id"),
			summary: attempts.summary,
		})
		.from(items)
		.innerJoin(attempts, failedAttempt)
		.where(and(eligible, needsDecision))
		.orderBy(asc(items.id))
		.limit(limit);

	let done = 0;
	for (const row of rows) {
		const lastFailure =
			row.summary?.trim().slice(0, 4000) || "No failure summary was recorded.";
		const subject = `Allow one more run of “${row.title}”`.slice(0, 300);
		const prompt = `This Work reached its run failure limit. Last failure: ${lastFailure}`;
		const metadata = jsonParameter(db, {
			source: LANE_FAILURE_DECISION_SOURCE,
			decisionCard: { kind: "decision" },
			laneRetry: {
				workItemVersion: row.version,
				attemptId: row.attemptId,
				summary: lastFailure,
			},
			evidenceRefs: [`/work/items/${row.id}`],
		});
		const [created] = await db
			.insert(interactions)
			.select(
				db
					.select({
						id: sql<string>`${laneFailureDecisionId(row.id, row.version)}`.as(
							"id",
						),
						orgId: items.orgId,
						workItemId: sql<string>`${items.id}`.as("work_item_id"),
						projectId: items.projectId,
						kind: sql<"question">`'question'`.as("kind"),
						subject: sql<string>`${subject}`.as("subject"),
						prompt: sql<string>`${prompt}`.as("prompt"),
						creatorType: sql<"system">`'system'`.as("creator_type"),
						creatorId: sql<string>`'tedix'`.as("creator_id"),
						targetType: sql<"user">`'user'`.as("target_type"),
						targetId: sql<string>`${items.accountableOwnerId}`.as("target_id"),
						createdAt: sql<string>`${now}`.as("created_at"),
						metadata: sql<string>`${metadata}`.as("metadata"),
					})
					.from(items)
					.innerJoin(attempts, failedAttempt)
					.where(
						and(
							eligible,
							needsDecision,
							eq(items.orgId, row.orgId),
							eq(items.id, row.id),
							eq(items.version, row.version),
							eq(attempts.id, row.attemptId),
						),
					),
			)
			.onConflictDoNothing({ target: interactions.id })
			.returning({ id: interactions.id });
		if (created) {
			done++;
			noteWorkItemChange(row.orgId, row.id);
		}
	}
	return done;
}
