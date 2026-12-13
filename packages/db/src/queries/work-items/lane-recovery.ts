import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	jsonParameter,
	jsonRead,
	jsonType,
	jsonWrite,
} from "../../core-store/dialect";
import { noteWorkItemChange } from "../../core-store/work-change";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { externalAgentSessions as d1ExternalAgentSessions } from "../../schema/external-agent-identity";
import { organizations as d1Organizations } from "../../schema/organizations";
import { workAgentSessions as d1WorkAgentSessions } from "../../schema/work-agent-sessions";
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
	laneFailureDecisionId,
	laneFailureRetry,
	staleLaneFailureDecision,
	LANE_FAILURE_DECISION_SOURCE,
} from "./lane-attempt-grants";

/** Source written on the grant and on the question, so each can be told apart. */
const LANE_REROUTE_SOURCE = "lane-failure-reroute";

/** A plan hold with no reason and no activity for this long releases itself. */
const REASONLESS_PLAN_HOLD_MS = 24 * 3_600_000;

/**
 * A reasonless plan hold whose coordinator session has not heartbeated for
 * this long, and that nobody has edited for this long, releases itself.
 */
const COORDINATOR_HEARTBEAT_MS = 24 * 3_600_000;

const PER_TICK = 25;

/**
 * Lane Work that reached its failure limit or sits behind a plan hold nobody
 * explained must not wait for a hand edit.
 *
 * - Low and medium risk Work that used up its task failures gets one more run
 *   on this Work version. The runner's routing model (Clef) picks the route for
 *   that run and writes its reason on the Work.
 * - If Work remains at its failure limit, its human owner gets a retry decision.
 * - A dispatch-plan hold with no reason and no activity for 24 hours is
 *   released.
 * - A dispatch-plan hold with no reason whose coordinator session has ended,
 *   or has not heartbeated for 24 hours, is released. Holds of a coordinator
 *   that is still reporting stay.
 */
export async function recoverStuckLaneWork(
	db: DbQueryClient,
	now: string,
	limit = PER_TICK,
) {
	const rerouted = await rerouteAfterFailureLimit(db, now, limit);
	await closeStaleLaneFailureDecisions(db, now, limit);
	const asked = await askLaneFailureDecision(db, now, limit);
	const released =
		(await releaseOrphanedPlanHolds(db, now, limit)) +
		(await releaseReasonlessPlanHolds(db, now, limit)) +
		(await releaseFailedResultHolds(db, now, limit));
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

async function closeStaleLaneFailureDecisions(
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

async function askLaneFailureDecision(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const interactions = coreTable(db, d1WorkInteractions);
	const failedAttempt = and(
		eq(items.orgId, attempts.orgId),
		eq(items.id, attempts.workItemId),
	);
	const eligible = and(
		laneFailureRetry(db, now),
		eq(items.accountableOwnerType, "user"),
		sql`EXISTS (SELECT 1 FROM organization_members AS owner
			WHERE owner.organization_id = ${items.orgId} AND owner.user_id = ${items.accountableOwnerId}
			AND owner.status = 'active' AND owner.kind = 'human')`,
	);
	const decisionId = sql`'lane-failure-decision:' || ${items.id} || ':' || ${items.version}`;
	const needsDecision = sql`NOT EXISTS (
		SELECT 1 FROM work_interactions existing
		WHERE existing.id = ${decisionId}
	)`;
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

function planHoldCandidates(db: DbQueryClient) {
	const items = coreTable(db, d1WorkItems);
	const reason = jsonRead(db, items.metadata, ["laneDispatch", "reason"]);
	return and(
		eq(items.disposition, "accepted"),
		eq(items.dispatchState, "held"),
		eq(items.executorType, "external_agent"),
		sql`${items.riskLevel} IN ('low', 'medium')`,
		sql`${items.handedInAt} IS NULL AND ${items.reviewWorkItemId} IS NULL`,
		sql`coalesce(trim(${reason}), '') = ''`,
	);
}

async function releaseReasonlessPlanHolds(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	const items = coreTable(db, d1WorkItems);
	const cutoff = new Date(
		Date.parse(now) - REASONLESS_PLAN_HOLD_MS,
	).toISOString();
	const held = and(
		planHoldCandidates(db),
		sql`coalesce(${items.updatedAt}, ${items.createdAt}) <= ${cutoff}`,
		sql`NOT EXISTS (SELECT 1 FROM work_events e WHERE e.org_id = ${items.orgId} AND e.work_item_id = ${items.id} AND e.occurred_at > ${cutoff})`,
		sql`NOT EXISTS (SELECT 1 FROM work_item_comments c WHERE c.org_id = ${items.orgId} AND c.work_item_id = ${items.id} AND c.created_at > ${cutoff})`,
		sql`NOT EXISTS (SELECT 1 FROM work_attempts a WHERE a.org_id = ${items.orgId} AND a.work_item_id = ${items.id} AND (a.outcome IS NULL OR a.finished_at > ${cutoff}))`,
		sql`NOT EXISTS (SELECT 1 FROM work_interactions i WHERE i.org_id = ${items.orgId} AND i.work_item_id = ${items.id} AND i.status = 'open')`,
		// A live coordinator's hold is its own to release.
		sql`NOT ${coordinatorSessionLive(db, cutoff)}`,
	);
	return releasePlanHolds(db, now, limit, held, () => ({
		body: "Released a dispatch-plan hold that had no reason and no activity for 24 hours. The Work can be started again.",
	}));
}

/**
 * The session that planned the Work is the one the platform stamped on it
 * (`metadata.agentSession`, with its `agentHarness`). It is live while its
 * Agent-Session record or its status-board report shows it active within the
 * bound; a session that ended reports nothing live. Both reads use a unique
 * key index.
 */
function coordinatorSessionLive(db: DbQueryClient, cutoff: string) {
	const items = coreTable(db, d1WorkItems);
	const session = jsonRead(db, items.metadata, ["agentSession"]);
	const harness = jsonRead(db, items.metadata, ["agentHarness"]);
	const agentSessions = coreTable(db, d1ExternalAgentSessions);
	const boardSessions = coreTable(db, d1WorkAgentSessions);
	return sql`(
		EXISTS (SELECT 1 FROM ${agentSessions} x WHERE x.organization_id = ${items.orgId}
			AND x.harness = ${harness} AND x.external_session_key = ${session}
			AND x.status = 'active' AND x.last_seen_at > ${cutoff})
		OR EXISTS (SELECT 1 FROM ${boardSessions} b WHERE b.organization_id = ${items.orgId}
			AND b.harness = ${harness}
			AND (b.session_key = ${session} OR b.session_key = substr(${session}, length(${harness}) + 2))
			AND b.state <> 'ended' AND b.last_event_at > ${cutoff})
	)`;
}

async function releaseOrphanedPlanHolds(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	const items = coreTable(db, d1WorkItems);
	const cutoff = new Date(
		Date.parse(now) - COORDINATOR_HEARTBEAT_MS,
	).toISOString();
	const session = jsonRead(db, items.metadata, ["agentSession"]);
	const held = and(
		planHoldCandidates(db),
		sql`${session} IS NOT NULL AND ${jsonRead(db, items.metadata, ["agentHarness"])} IS NOT NULL`,
		sql`coalesce(${items.updatedAt}, ${items.createdAt}) <= ${cutoff}`,
		sql`NOT EXISTS (SELECT 1 FROM work_attempts a WHERE a.org_id = ${items.orgId} AND a.work_item_id = ${items.id} AND a.outcome IS NULL)`,
		sql`NOT ${coordinatorSessionLive(db, cutoff)}`,
	);
	return releasePlanHolds(db, now, limit, held, (row) => ({
		body: `Released a dispatch-plan hold: its coordinator session ${row.coordinator ?? "(unknown)"} has ended or has not reported for 24 hours. The Work can be started again.`,
		coordinator: row.coordinator,
	}));
}

async function releaseFailedResultHolds(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	const items = coreTable(db, d1WorkItems);
	const held = and(
		eq(items.disposition, "accepted"),
		eq(items.dispatchState, "held"),
		eq(items.executorType, "external_agent"),
		sql`${items.handedInAt} IS NULL`,
		sql`${jsonRead(db, items.metadata, ["laneDispatch", "reason"])} =
			'An earlier run already recorded a result for this version of the task, so no agent starts it again.'`,
		// Match the exact legacy note to the latest canonical Attempt.
		sql`EXISTS (
			SELECT 1 FROM work_attempts AS prior
			WHERE prior.org_id = ${items.orgId} AND prior.work_item_id = ${items.id}
				AND prior.outcome IN ('failed', 'rejected')
				AND prior.attempt_number = (
					SELECT max(latest.attempt_number) FROM work_attempts AS latest
					WHERE latest.org_id = ${items.orgId} AND latest.work_item_id = ${items.id}
				)
				AND ${jsonRead(db, sql`prior.metadata`, ["dispatchVersion"], "number")} = ${items.version} - 1
				AND ${jsonRead(db, items.metadata, ["laneDispatch", "note"])} =
					('Admission held: Attempt ' || prior.id || ' already recorded a ' || prior.outcome ||
					 ' result for Work revision ' || (${items.version} - 1) || '. A new Work revision is dispatched again.')
		)`,
	);
	return releasePlanHolds(
		db,
		now,
		limit,
		held,
		() => ({
			body: "Released the earlier-result hold because the Attempt failed or was rejected. The normal retry limit still applies.",
		}),
		{ carryRetryHistory: true },
	);
}

async function releasePlanHolds(
	db: DbQueryClient,
	now: string,
	limit: number,
	held: ReturnType<typeof and>,
	describe: (row: { coordinator: string | null }) => {
		body: string;
		coordinator?: string | null;
	},
	options?: { carryRetryHistory: true },
) {
	const items = coreTable(db, d1WorkItems);
	const events = coreTable(db, d1WorkEvents);
	const comments = coreTable(db, d1WorkItemComments);
	const organizations = coreTable(db, d1Organizations);
	const carryRetryHistory = options?.carryRetryHistory;
	const rows = await db
		.select({
			orgId: items.orgId,
			id: items.id,
			version: items.version,
			metadata: items.metadata,
			coordinator: jsonRead(db, items.metadata, ["agentSession"]).as(
				"plan_coordinator",
			),
		})
		.from(items)
		.where(
			and(
				held,
				carryRetryHistory
					? // bound-params: SQL subquery. Organization IDs add no bound parameters.
						inArray(
							items.orgId,
							db.select({ id: organizations.id }).from(organizations),
						)
					: undefined,
			),
		)
		// Seek the lane index for each organization instead of walking all Work IDs.
		.orderBy(
			...(carryRetryHistory
				? [
						asc(items.orgId),
						asc(items.executorId),
						asc(items.createdAt),
						asc(items.id),
					]
				: [asc(items.updatedAt), asc(items.id)]),
		)
		.limit(limit);
	let done = 0;
	for (const row of rows) {
		const { body, coordinator } = describe({
			coordinator: row.coordinator as string | null,
		});
		// Keep what the owner pinned; the coordinator's note and score go.
		const plan = isRecord(row.metadata?.laneDispatch)
			? row.metadata.laneDispatch
			: {};
		const kept = Object.fromEntries(
			["repository", "executor", "model"]
				.filter((key) => plan[key] !== undefined && plan[key] !== null)
				.map((key) => [key, plan[key]]),
		);
		const clearedPlan = jsonWrite(
			db,
			items.metadata,
			["laneDispatch"],
			Object.keys(kept).length ? kept : null,
		);
		const [released] = await db.batch([
			db
				.update(items)
				.set({
					dispatchState: "ready",
					// The legacy hold bumped the Work version without changing the task.
					metadata: carryRetryHistory
						? jsonWrite(
								db,
								clearedPlan,
								["retryHoldReleasedAtVersion"],
								row.version,
							)
						: clearedPlan,
					updatedAt: now,
				})
				.where(
					and(
						held,
						eq(items.orgId, row.orgId),
						eq(items.id, row.id),
						eq(items.version, row.version),
					),
				)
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
							sql<string>`${jsonParameter(db, { reason: body, workItemVersion: row.version, ...(coordinator ? { coordinatorSession: coordinator } : {}) })}`.as(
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
