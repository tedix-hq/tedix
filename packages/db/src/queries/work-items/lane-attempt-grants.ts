import {
	and,
	eq,
	exists,
	inArray,
	isNotNull,
	ne,
	notExists,
	notInArray,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead, jsonType } from "../../core-store/dialect";
import { workInteractions as d1WorkInteractions } from "../../schema/work-interactions";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { WorkControlError } from "./factory-validation";
import { noteWorkItemChange } from "../../core-store/work-change";
import {
	laneDispatchHasNoSettledResult,
	laneLatestTaskFailure,
	workAttemptLimitAvailable,
} from "./attempt-limit";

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

export const LANE_FAILURE_DECISION_SOURCE = "lane-failure-limit";

export const laneFailureDecisionId = (id: string, version: number) =>
	`lane-failure-decision:${id}:${version}`;

export function laneFailureRetry(db: DbQueryClient, now: string) {
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	return and(
		eq(items.disposition, "accepted"),
		eq(items.executorType, "external_agent"),
		eq(items.dispatchState, "ready"),
		eq(attempts.id, laneLatestTaskFailure(db)),
		inArray(attempts.outcome, ["failed", "rejected"]).inlineParams(),
		sql`${jsonType(db, items.metadata, ["factoryCycle"])} IS NULL`,
		sql`(${items.maxAttempts} IS NULL OR ${items.maxAttempts} BETWEEN 1 AND 20)`,
		sql`NOT ${workAttemptLimitAvailable(db)}`,
		laneDispatchHasNoSettledResult(db),
		sql`NOT EXISTS (
			SELECT 1 FROM work_attempts AS live
			WHERE live.org_id = ${items.orgId} AND live.work_item_id = ${items.id}
			AND live.outcome IS NULL AND live.expires_at > ${now}
		)`,
		sql`NOT EXISTS (
			SELECT 1 FROM work_events AS prior_grant
			WHERE prior_grant.org_id = ${items.orgId} AND prior_grant.attempt_id = ${attempts.id}
			AND prior_grant.event_type = ${LANE_ATTEMPT_GRANTED}
		)`,
	);
}

/** The inbox hides stale decisions immediately, even before the recovery job closes them. */
export function staleLaneFailureDecision(db: DbQueryClient, now: string) {
	const requests = coreTable(db, d1WorkInteractions);
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	return and(
		isNotNull(requests.source),
		eq(requests.source, LANE_FAILURE_DECISION_SOURCE).inlineParams(),
		eq(requests.creatorType, "system").inlineParams(),
		notExists(
			db
				.select({ one: sql`1` })
				.from(items)
				.innerJoin(
					attempts,
					and(
						eq(attempts.orgId, items.orgId),
						eq(attempts.workItemId, items.id),
					),
				)
				.where(
					and(
						eq(items.orgId, requests.orgId),
						eq(items.id, requests.workItemId),
						eq(items.accountableOwnerType, requests.targetType),
						eq(items.accountableOwnerId, requests.targetId),
						eq(
							requests.id,
							sql`'lane-failure-decision:' || ${items.id} || ':' || ${items.version}`,
						),
						laneFailureRetry(db, now),
					),
				),
		),
	)!;
}

export async function readLaneFailureRetry(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		workItemVersion: number;
		now: string;
	},
) {
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const [retry] = await db
		.select({
			workItemVersion: items.version,
			attemptId: attempts.id,
			summary: attempts.summary,
		})
		.from(items)
		.innerJoin(
			attempts,
			and(eq(attempts.orgId, items.orgId), eq(attempts.workItemId, items.id)),
		)
		.where(
			and(
				eq(items.orgId, p.orgId),
				eq(items.id, p.workItemId),
				eq(items.version, p.workItemVersion),
				laneFailureRetry(db, p.now),
			),
		);
	return retry;
}

/**
 * Record a grant of one extra lane Attempt, replacing one failed, rejected or
 * expired Attempt of the same open Work. The event row is the audit record:
 * who granted it, why, and which Attempt it replaces. Each Attempt can be
 * replaced once, so a grant never raises the budget by more than one.
 */
export async function grantLaneAttempt(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		actor:
			| { type: "user" | "tedi"; id: string; sessionId?: never }
			| { type: "external_agent"; id: string; sessionId: string };
		expectedWorkItemVersion: number;
		requireFailureLimit?: boolean;
		requireAccountableOwner?: boolean;
		reason: string;
		now: string;
	},
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workEvents = coreTable(db, d1WorkEvents);
	const priorGrant = alias(workEvents, "e");
	noteWorkItemChange(p.orgId, p.workItemId);
	const workItems = coreTable(db, d1WorkItems);
	// The unique event ID also deduplicates concurrent grants of the same retry.
	const grantId = `lane-attempt-grant:${p.attemptId}`;
	const insertGrant = db
		.insert(workEvents)
		.select(
			db
				.select({
					id: sql<string>`${grantId}`.as("id"),
					orgId: workAttempts.orgId,
					workItemId: workAttempts.workItemId,
					attemptId: sql<string>`${workAttempts.id}`.as("attempt_id"),
					eventType: sql<string>`${LANE_ATTEMPT_GRANTED}`.as("event_type"),
					actorType: sql<string>`${p.actor.type}`.as("actor_type"),
					actorId: sql<string>`${p.actor.id}`.as("actor_id"),
					actorSessionId: sql<string | null>`${p.actor.sessionId ?? null}`.as(
						"actor_session_id",
					),
					payload:
						coreStore(db) === "postgres"
							? sql<string>`jsonb_build_object('reason', ${p.reason}::text, 'workItemVersion', ${workItems.version})`.as(
									"payload",
								)
							: sql<string>`json_object('reason', ${p.reason}, 'workItemVersion', ${workItems.version})`.as(
									"payload",
								),
					occurredAt: sql<string>`${p.now}`.as("occurred_at"),
				})
				.from(workAttempts)
				.innerJoin(
					workItems,
					and(
						eq(workItems.orgId, workAttempts.orgId),
						eq(workItems.id, workAttempts.workItemId),
					),
				)
				.where(
					and(
						eq(workAttempts.orgId, p.orgId),
						eq(workAttempts.workItemId, p.workItemId),
						eq(workAttempts.id, p.attemptId),
						eq(workItems.version, p.expectedWorkItemVersion),
						p.requireFailureLimit ? laneFailureRetry(db, p.now) : undefined,
						p.requireAccountableOwner
							? p.actor.type === "external_agent"
								? sql`0 = 1`
								: and(
										eq(workItems.accountableOwnerType, p.actor.type),
										eq(workItems.accountableOwnerId, p.actor.id),
									)
							: undefined,
						p.actor.type === "external_agent"
							? or(
									ne(workAttempts.executorType, "external_agent"),
									ne(workAttempts.executorId, p.actor.id),
								)
							: undefined,
						// Lane limits count rejected runs, such as an incomplete result.
						inArray(workAttempts.outcome, [
							"failed",
							"rejected",
							"expired",
						]).inlineParams(),
						notInArray(workItems.disposition, [
							"completed",
							"cancelled",
						]).inlineParams(),
						notExists(
							db
								.select({ one: sql`1` })
								.from(priorGrant)
								.where(
									and(
										eq(priorGrant.orgId, p.orgId),
										eq(priorGrant.attemptId, p.attemptId),
										eq(priorGrant.eventType, LANE_ATTEMPT_GRANTED),
									),
								),
						),
					),
				),
		)
		.onConflictDoNothing({ target: workEvents.id })
		.returning({
			id: workEvents.id,
			attemptId: workEvents.attemptId,
			occurredAt: workEvents.occurredAt,
		});
	const interactions = coreTable(db, d1WorkInteractions);
	// Close the same decision whether the grant came from the card, Work page, or LEAD.
	const [grants] = await db.batch([
		insertGrant,
		db
			.update(interactions)
			.set({
				status: "cancelled",
				cancelledAt: p.now,
				resolutionFence: grantId,
				version: sql`${interactions.version} + 1`,
			})
			.where(
				and(
					eq(interactions.orgId, p.orgId),
					eq(interactions.workItemId, p.workItemId),
					eq(
						interactions.id,
						laneFailureDecisionId(p.workItemId, p.expectedWorkItemVersion),
					),
					eq(interactions.creatorType, "system"),
					eq(interactions.status, "open"),
					staleLaneFailureDecision(db, p.now),
					exists(
						db
							.select({ one: sql`1` })
							.from(workEvents)
							.where(
								and(
									eq(workEvents.orgId, p.orgId),
									eq(workEvents.id, grantId),
									eq(workEvents.occurredAt, p.now),
								),
							),
					),
				),
			),
		buildReleaseGrantedCheckVerdictHold(
			db,
			p.orgId,
			p.workItemId,
			p.now,
			grantId,
		),
	]);
	const [grant] = grants;
	if (!grant)
		throw new WorkControlError(
			"CONFLICT",
			p.requireFailureLimit
				? "The failure-limit hold changed. Refresh this Work Item before allowing another run."
				: "Only a failed, rejected or expired Attempt of unchanged open Work can be replaced, and only once. A LEAD cannot replace its own Attempt",
		);
	return { ...grant, workItemId: p.workItemId, reason: p.reason };
}
