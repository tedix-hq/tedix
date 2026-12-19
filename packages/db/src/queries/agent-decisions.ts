/**
 * Agent decision journal reads. Records live in `learning_interaction_events`
 * on surface `agent_decision`: a decision is an event of kind `decided`; an
 * outcome is an event targeting it (`target_type = agent_decision`). Writes
 * go through `recordLearningInteraction`.
 */

import { and, count, desc, eq, gte, or, type SQL } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { anyIds, jsonRead } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	type LearningInteractionEventRow,
	learningInteractionEvents as d1LearningInteractionEvents,
} from "../schema/learning-feedback";
import { organizationMembers as d1OrganizationMembers } from "../schema/organization-members";

export const AGENT_DECISION_SURFACE = "agent_decision";
export const AGENT_DECISION_TARGET_TYPE = "agent_decision";

/** `created_at` is stored as UTC `YYYY-MM-DD HH:MM:SS` text on D1 and Postgres. */
function utcTimestampText(iso: string): string {
	return new Date(iso).toISOString().slice(0, 19).replace("T", " ");
}

/** Decisions one Agent-Session recorded since `since` (by write time). */
export async function countAgentDecisionsRecordedSince(
	db: DbQueryClient,
	input: { organizationId: string; agentSession: string; since: string },
): Promise<number> {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	const [row] = await db
		.select({ total: count() })
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, input.organizationId),
				eq(learningInteractionEvents.surface, AGENT_DECISION_SURFACE),
				eq(learningInteractionEvents.eventKind, "decided"),
				eq(learningInteractionEvents.threadId, input.agentSession),
				gte(learningInteractionEvents.createdAt, utcTimestampText(input.since)),
			),
		)
		.limit(1);
	return Number(row?.total ?? 0);
}

/** One journaled decision of this organization, or null. */
export async function getAgentDecisionEvent(
	db: DbQueryClient,
	input: { organizationId: string; decisionId: string },
): Promise<LearningInteractionEventRow | null> {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	const [row] = await db
		.select()
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, input.organizationId),
				eq(learningInteractionEvents.id, input.decisionId),
				eq(learningInteractionEvents.surface, AGENT_DECISION_SURFACE),
				eq(learningInteractionEvents.eventKind, "decided"),
			),
		)
		.limit(1);
	return row ?? null;
}

/**
 * Decisions made since `since`, newest first, optionally only those recorded
 * by the given identities or agent sessions, plus every outcome recorded for
 * them. `recordedBy.actors` matches the stamped credential; `threadIds` matches
 * the journaled Agent-Session so a viewer sees decisions their own agent
 * sessions recorded under any credential. `decisionClass` filters before the
 * limit so an older class is not crowded out by newer rows of other classes.
 */
export async function listAgentDecisionJournal(
	db: DbQueryClient,
	input: {
		organizationId: string;
		since: string;
		limit: number;
		recordedBy?: {
			actors: Array<{
				actorType: LearningInteractionEventRow["actorType"];
				actorId: string;
			}>;
			threadIds?: string[];
		};
		issueKey?: string;
		decisionClass?: string;
	},
): Promise<LearningInteractionEventRow[]> {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	let scope: SQL | undefined;
	if (input.recordedBy) {
		const predicates: SQL[] = [];
		const actorIdsByType = new Map<
			LearningInteractionEventRow["actorType"],
			Set<string>
		>();
		for (const actor of input.recordedBy.actors) {
			let ids = actorIdsByType.get(actor.actorType);
			if (!ids) {
				ids = new Set();
				actorIdsByType.set(actor.actorType, ids);
			}
			ids.add(actor.actorId);
		}
		for (const [actorType, ids] of actorIdsByType) {
			const match = and(
				eq(learningInteractionEvents.actorType, actorType),
				anyIds(db, learningInteractionEvents.actorId, [...ids]),
			);
			if (match) predicates.push(match);
		}
		const threadIds = [...new Set(input.recordedBy.threadIds ?? [])];
		if (threadIds.length > 0) {
			predicates.push(
				anyIds(db, learningInteractionEvents.threadId, threadIds),
			);
		}
		if (predicates.length === 0) return [];
		scope = predicates.length === 1 ? predicates[0] : or(...predicates);
	}

	const decisions = await db
		.select()
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, input.organizationId),
				eq(learningInteractionEvents.surface, AGENT_DECISION_SURFACE),
				eq(learningInteractionEvents.eventKind, "decided"),
				gte(learningInteractionEvents.occurredAt, input.since),
				scope,
				input.issueKey
					? eq(learningInteractionEvents.issueKey, input.issueKey)
					: undefined,
				input.decisionClass
					? eq(
							jsonRead(db, learningInteractionEvents.metadata, [
								"decisionClass",
							]),
							input.decisionClass,
						)
					: undefined,
			),
		)
		.orderBy(
			desc(learningInteractionEvents.occurredAt),
			desc(learningInteractionEvents.id),
		)
		.limit(input.limit);

	if (decisions.length === 0) return [];
	const decisionIds = decisions.map((row) => row.id);
	const outcomes = await db
		.select()
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, input.organizationId),
				eq(learningInteractionEvents.scopeKind, "organization"),
				eq(learningInteractionEvents.scopeId, input.organizationId),
				eq(learningInteractionEvents.targetType, AGENT_DECISION_TARGET_TYPE),
				anyIds(db, learningInteractionEvents.targetId, decisionIds),
			),
		)
		.orderBy(desc(learningInteractionEvents.occurredAt))
		.limit(decisionIds.length * 5);

	return [...decisions, ...outcomes];
}

/**
 * Which of the given decisions already carry an outcome event. Daily review
 * cards stay open until every decision they list has one.
 */
export async function listAgentDecisionsWithOutcome(
	db: DbQueryClient,
	input: { organizationId: string; decisionIds: readonly string[] },
): Promise<Set<string>> {
	const ids = [...new Set(input.decisionIds)];
	if (ids.length === 0) return new Set();
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	const rows = await db
		.selectDistinct({ targetId: learningInteractionEvents.targetId })
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, input.organizationId),
				eq(learningInteractionEvents.surface, AGENT_DECISION_SURFACE),
				eq(learningInteractionEvents.targetType, AGENT_DECISION_TARGET_TYPE),
				anyIds(db, learningInteractionEvents.targetId, ids),
			),
		)
		.limit(ids.length);
	const decided = new Set<string>();
	for (const row of rows) if (row.targetId) decided.add(row.targetId);
	return decided;
}

/**
 * People whose agents recorded decisions since `since`, across
 * organizations, for the scheduled morning review. Bounded.
 */
export async function listAgentDecisionRecorders(
	db: DbQueryClient,
	input: { since: string; limit: number },
): Promise<Array<{ organizationId: string; userId: string }>> {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	const rows = await db
		.selectDistinct({
			organizationId: learningInteractionEvents.organizationId,
			actorId: learningInteractionEvents.actorId,
		})
		.from(learningInteractionEvents)
		.where(
			and(
				gte(learningInteractionEvents.createdAt, utcTimestampText(input.since)),
				eq(learningInteractionEvents.surface, AGENT_DECISION_SURFACE),
				eq(learningInteractionEvents.eventKind, "decided"),
				eq(learningInteractionEvents.actorType, "user"),
			),
		)
		.limit(input.limit);
	return rows.flatMap((row) =>
		row.actorId
			? [{ organizationId: row.organizationId, userId: row.actorId }]
			: [],
	);
}

/**
 * The active member a recorded decision belongs to: journal events carry the
 * caller's identity-provider subject, Deck cards address the member user id.
 */
export async function getActiveMemberUserIdForSubject(
	db: DbQueryClient,
	input: { organizationId: string; subject: string },
): Promise<string | null> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const [row] = await db
		.select({ userId: organizationMembers.userId })
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, input.organizationId),
				eq(organizationMembers.status, "active"),
				or(
					eq(organizationMembers.descopeUserId, input.subject),
					eq(organizationMembers.userId, input.subject),
				),
			),
		)
		.limit(1);
	return row?.userId ?? null;
}
