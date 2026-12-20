import {
	and,
	count,
	desc,
	eq,
	gte,
	inArray,
	isNotNull,
	lt,
	lte,
	max,
	ne,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { booleanValue, coreStore, jsonRead } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	type LearningInteractionEventRow,
	learningInteractionEvents as d1LearningInteractionEvents,
} from "../schema/learning-feedback";
import { prefixedColumns } from "../utils/select";

export async function listLearningInteractions(
	db: DbClient,
	input: {
		organizationId: string;
		tediId?: string;
		personalScopeId?: string | null;
		eventKind?: LearningInteractionEventRow["eventKind"];
		scopeKind?: LearningInteractionEventRow["scopeKind"];
		scopeId?: string;
		issueKey?: string;
		/** Only events that carry an issue key. */
		withIssueKey?: boolean;
		/** Only events on these producer surfaces. */
		surfaces?: string[];
		excludeFeedImpressions?: boolean;
		since?: string;
		until?: string;
		limit: number;
	},
): Promise<LearningInteractionEventRow[]> {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	const conditions = [
		eq(learningInteractionEvents.organizationId, input.organizationId),
	];
	if (input.tediId) {
		conditions.push(eq(learningInteractionEvents.tediId, input.tediId));
	}
	if (input.eventKind) {
		conditions.push(eq(learningInteractionEvents.eventKind, input.eventKind));
	}
	if (input.scopeKind) {
		conditions.push(eq(learningInteractionEvents.scopeKind, input.scopeKind));
	}
	if (input.scopeId) {
		conditions.push(eq(learningInteractionEvents.scopeId, input.scopeId));
	}
	if (input.issueKey) {
		conditions.push(eq(learningInteractionEvents.issueKey, input.issueKey));
	}
	if (input.withIssueKey) {
		conditions.push(isNotNull(learningInteractionEvents.issueKey));
	}
	if (input.surfaces) {
		if (input.surfaces.length === 0) return [];
		// bound-params: callers pass a fixed list of producer surfaces
		conditions.push(inArray(learningInteractionEvents.surface, input.surfaces));
	}
	if (input.excludeFeedImpressions) {
		conditions.push(
			or(
				ne(learningInteractionEvents.surface, "focus_feed"),
				ne(learningInteractionEvents.eventKind, "delivered"),
			)!,
		);
	}
	if (input.since) {
		conditions.push(gte(learningInteractionEvents.occurredAt, input.since));
	}
	if (input.until) {
		conditions.push(lte(learningInteractionEvents.occurredAt, input.until));
	}
	if (
		!input.tediId &&
		!input.eventKind &&
		!input.scopeKind &&
		!input.scopeId &&
		!input.issueKey &&
		!input.withIssueKey &&
		!input.surfaces &&
		!input.excludeFeedImpressions
	) {
		// Limit each visible scope before merging. A tenant-time walk can read
		// every other person's private event before finding this person's history.
		const newest = (scope: SQL, source: SQL) =>
			db
				.select(prefixedColumns(learningInteractionEvents, "history"))
				.from(source)
				.where(and(...conditions, scope))
				.orderBy(desc(learningInteractionEvents.occurredAt))
				.limit(input.limit);
		// Literal predicate implies the partial index; hints keep production
		// statistics from choosing a tenant-wide index for either branch.
		const shared = newest(
			sql`scope_kind <> 'personal'`,
			coreStore(db) === "d1"
				? sql`${learningInteractionEvents} INDEXED BY idx_learning_event_shared_occurred`
				: sql`${learningInteractionEvents}`,
		);
		if (!input.personalScopeId) return shared;
		const sharedHistory = shared.as("shared_history");
		const personalHistory = newest(
			and(
				eq(learningInteractionEvents.scopeKind, "personal"),
				eq(learningInteractionEvents.scopeId, input.personalScopeId),
			)!,
			coreStore(db) === "d1"
				? sql`${learningInteractionEvents} INDEXED BY idx_learning_event_scope_occurred`
				: sql`${learningInteractionEvents}`,
		).as("personal_history");
		return db
			.select()
			.from(sharedHistory)
			.unionAll(db.select().from(personalHistory))
			.orderBy(desc(sql.identifier("history_occurredAt")))
			.limit(input.limit);
	}
	conditions.push(
		input.personalScopeId
			? (or(
					ne(learningInteractionEvents.scopeKind, "personal"),
					and(
						eq(learningInteractionEvents.scopeKind, "personal"),
						eq(learningInteractionEvents.scopeId, input.personalScopeId),
					),
				) as (typeof conditions)[number])
			: ne(learningInteractionEvents.scopeKind, "personal"),
	);
	const rows = await db
		.select()
		.from(learningInteractionEvents)
		.where(and(...conditions))
		.orderBy(desc(learningInteractionEvents.occurredAt))
		.limit(input.limit);
	return rows;
}

function notCorrectedLearningEvent(db: DbQueryClient) {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	return sql`NOT EXISTS (SELECT 1 FROM learning_interaction_events AS correction WHERE correction.organization_id = ${learningInteractionEvents.organizationId} AND correction.actor_id = ${learningInteractionEvents.actorId} AND correction.scope_kind = ${learningInteractionEvents.scopeKind} AND correction.scope_id = ${learningInteractionEvents.scopeId} AND correction.event_kind = 'undone' AND ${jsonRead(db, sql`correction.metadata`, ["learningCorrection"], "boolean")} = ${booleanValue(db, true)} AND ${jsonRead(db, sql`correction.metadata`, ["correctsEventId"])} = ${learningInteractionEvents.id})`;
}

/**
 * Server-side reflection read of one organization's events on the given
 * surfaces, every scope included. Personal events are returned for every
 * member: only the reflection workflow (a service actor that writes governed,
 * review-pending memory) may call this — never a user-facing handler, which
 * must use {@link listLearningInteractions} and its personal-scope fence.
 */
export async function listLearningInteractionsForReflection(
	db: DbClient,
	input: {
		organizationId: string;
		surfaces: string[];
		since: string;
		limit: number;
	},
): Promise<LearningInteractionEventRow[]> {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	if (input.surfaces.length === 0) return [];
	return db
		.select()
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, input.organizationId),
				notCorrectedLearningEvent(db),
				// bound-params: callers pass a fixed list of producer surfaces
				inArray(learningInteractionEvents.surface, input.surfaces),
				gte(learningInteractionEvents.occurredAt, input.since),
			),
		)
		.orderBy(desc(learningInteractionEvents.occurredAt))
		.limit(input.limit);
}

/**
 * Factory verdict events of one organization whose decision class starts
 * with `classPrefix` (`factory:<source label>:`), every reviewer included,
 * newest first. Only the weekly factory weight job reads this: it fits
 * source and per-reviewer weights and never exposes one person's events to
 * another.
 */
export async function listFactoryVerdictEvents(
	db: DbClient,
	input: {
		organizationId: string;
		classPrefix: string;
		since: string;
		limit: number;
	},
): Promise<LearningInteractionEventRow[]> {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	return db
		.select()
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, input.organizationId),
				eq(learningInteractionEvents.surface, "decision_deck"),
				gte(learningInteractionEvents.occurredAt, input.since),
				sql`substr(${jsonRead(db, learningInteractionEvents.metadata, ["decisionClass"])}, 1, ${input.classPrefix.length}) = ${input.classPrefix}`,
				notCorrectedLearningEvent(db),
			),
		)
		.orderBy(desc(learningInteractionEvents.occurredAt))
		.limit(input.limit);
}

export interface LearningOwnerSummary {
	ownerUserId: string;
	events: number;
	newestAt: string;
}

/**
 * The people with personal-scope events on these surfaces, with how many and
 * the newest. Reflection-only (same fence as
 * {@link listLearningInteractionsForReflection}): a miner learns each person's
 * whole history and skips one whose history has not changed.
 */
export async function listLearningOwnersForReflection(
	db: DbClient,
	input: {
		organizationId: string;
		surfaces: string[];
		limit: number;
		/** Only this person. */
		ownerUserId?: string;
	},
): Promise<LearningOwnerSummary[]> {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	if (input.surfaces.length === 0) return [];
	const newestAt = max(learningInteractionEvents.occurredAt);
	const events = count();
	const rows = await db
		.select({
			ownerUserId: learningInteractionEvents.scopeId,
			events,
			newestAt,
		})
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, input.organizationId),
				eq(learningInteractionEvents.scopeKind, "personal"),
				// bound-params: callers pass a fixed list of producer surfaces
				inArray(learningInteractionEvents.surface, input.surfaces),
				input.ownerUserId
					? eq(learningInteractionEvents.scopeId, input.ownerUserId)
					: undefined,
			),
		)
		.groupBy(learningInteractionEvents.scopeId)
		.orderBy(desc(newestAt))
		.limit(input.limit);
	return rows.flatMap((row) =>
		row.ownerUserId && row.newestAt
			? [
					{
						ownerUserId: row.ownerUserId,
						events: Number(row.events),
						newestAt: row.newestAt,
					},
				]
			: [],
	);
}

/**
 * One page of a person's own events on these surfaces, newest first, strictly
 * older than `before` (occurredAt, then id). Reflection-only.
 */
export async function listOwnerLearningInteractionsPage(
	db: DbClient,
	input: {
		organizationId: string;
		ownerUserId: string;
		surfaces: string[];
		before: { occurredAt: string; id: string } | null;
		limit: number;
	},
): Promise<LearningInteractionEventRow[]> {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	if (input.surfaces.length === 0) return [];
	return db
		.select()
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, input.organizationId),
				notCorrectedLearningEvent(db),
				eq(learningInteractionEvents.scopeKind, "personal"),
				eq(learningInteractionEvents.scopeId, input.ownerUserId),
				// bound-params: callers pass a fixed list of producer surfaces
				inArray(learningInteractionEvents.surface, input.surfaces),
				input.before
					? or(
							lt(learningInteractionEvents.occurredAt, input.before.occurredAt),
							and(
								eq(
									learningInteractionEvents.occurredAt,
									input.before.occurredAt,
								),
								lt(learningInteractionEvents.id, input.before.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(
			desc(learningInteractionEvents.occurredAt),
			desc(learningInteractionEvents.id),
		)
		.limit(input.limit);
}
