import {
	and,
	eq,
	exists,
	inArray,
	ne,
	notExists,
	notInArray,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import { workInteractions as d1WorkInteractions } from "../../schema/work-interactions";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { WorkControlError } from "./factory-validation";
import {
	laneFailureDecisionId,
	laneFailureRetry,
	staleLaneFailureDecision,
} from "./lane-failure-decisions";
import {
	buildReleaseGrantedCheckVerdictHold,
	LANE_ATTEMPT_GRANTED,
} from "./lane-verdict-hold-grants";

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
