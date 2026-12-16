import type { JsonValue } from "@tedix/api-contract/schemas/common";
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
import {
	anyIds,
	booleanValue,
	coreStore,
	jsonRead,
} from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	type LearningInteractionEventRow,
	learningInteractionEvents as d1LearningInteractionEvents,
	personalDecisionHistory,
	decisionHistoryEvent,
	sharedDecisionHistory,
} from "../schema/learning-feedback";
import { batchNonEmpty, chunkForBoundParams } from "../utils/batch";
import { prefixedColumns } from "../utils/select";
import { LearningFeedbackIdempotencyConflictError } from "./learning-feedback-errors";

type LearningInteractionKind = LearningInteractionEventRow["eventKind"];
type LearningScopeKind = LearningInteractionEventRow["scopeKind"];
type LearningSignalClass = LearningInteractionEventRow["signalClass"];

export async function recordLearningInteraction(
	db: DbQueryClient,
	input: {
		organizationId: string;
		actorType: LearningInteractionEventRow["actorType"];
		actorId?: string | null;
		tediId?: string | null;
		clientEventId: string;
		signalClass?: LearningSignalClass;
		eventKind: LearningInteractionKind;
		scopeKind: LearningScopeKind;
		scopeId: string;
		issueKey?: string | null;
		surface: string;
		targetType?: string | null;
		targetId?: string | null;
		threadId?: string | null;
		runId?: string | null;
		metadata?: Record<string, JsonValue> | null;
		occurredAt: string;
		/** The same event may arrive from another thread; keep the first one. */
		replayAcrossThreads?: boolean;
	},
): Promise<{ event: LearningInteractionEventRow; duplicate: boolean }> {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	const { replayAcrossThreads, ...values } = input;
	const inserted = await db
		.insert(learningInteractionEvents)
		.values({ ...values, signalClass: input.signalClass ?? "quality" })
		.onConflictDoNothing({
			target: [
				learningInteractionEvents.organizationId,
				learningInteractionEvents.clientEventId,
			],
		})
		.returning();
	const insertedRow = inserted[0];
	if (insertedRow) {
		return { event: insertedRow, duplicate: false };
	}

	const existing = await db
		.select()
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, input.organizationId),
				eq(learningInteractionEvents.clientEventId, input.clientEventId),
			),
		)
		.limit(1);
	const existingRow = existing[0];
	if (!existingRow) {
		throw new Error("Learning interaction conflict did not resolve to a row");
	}
	if (
		existingRow.actorType !== input.actorType ||
		existingRow.actorId !== (input.actorId ?? null) ||
		existingRow.tediId !== (input.tediId ?? null) ||
		existingRow.signalClass !== (input.signalClass ?? "quality") ||
		existingRow.eventKind !== input.eventKind ||
		existingRow.scopeKind !== input.scopeKind ||
		existingRow.scopeId !== input.scopeId ||
		existingRow.issueKey !== (input.issueKey ?? null) ||
		existingRow.surface !== input.surface ||
		existingRow.targetType !== (input.targetType ?? null) ||
		existingRow.targetId !== (input.targetId ?? null) ||
		(!replayAcrossThreads &&
			existingRow.threadId !== (input.threadId ?? null)) ||
		existingRow.runId !== (input.runId ?? null)
	) {
		throw new LearningFeedbackIdempotencyConflictError("interaction");
	}
	return { event: existingRow, duplicate: true };
}

export async function listLearningInteractions(
	db: DbClient,
	input: {
		organizationId: string;
		tediId?: string;
		personalScopeId?: string | null;
		eventKind?: LearningInteractionKind;
		scopeKind?: LearningScopeKind;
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

/**
 * The newest decision history a person's decision model may learn from: every
 * event that is not personal plus, when a person is given, that person's own
 * personal events; decision-learning surfaces only, Feed impressions left out,
 * newest first.
 *
 * Each half walks its own partial index in time order and stops at `limit`;
 * it states that index's WHERE word for word, which is what lets SQLite use it.
 */
export function buildDecisionLearningHistoryStatement(
	db: DbQueryClient,
	input: {
		organizationId: string;
		personalScopeId: string | null;
		limit: number;
	},
) {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	// Production statistics make the planner prefer idx_learning_event_org_occurred
	// for the shared read, walking ~17k of a tenant's newest events per call
	// (48 s of main D1 time in 13 min on 21 Nov 2026). The hint keeps it on the
	// partial index whose WHERE this read states word for word.
	const newest = (history: SQL | undefined, hinted = false) =>
		db
			.select(prefixedColumns(learningInteractionEvents, "history"))
			.from(
				hinted && coreStore(db) === "d1"
					? sql`${learningInteractionEvents} INDEXED BY idx_learning_event_decision_history_shared`
					: learningInteractionEvents,
			)
			.where(
				and(
					eq(learningInteractionEvents.organizationId, input.organizationId),
					history,
				),
			)
			.orderBy(desc(learningInteractionEvents.occurredAt))
			.limit(input.limit);
	const shared = newest(sharedDecisionHistory, true);
	if (!input.personalScopeId) return shared;
	const sharedHistory = shared.as("shared_history");
	const personalHistory = newest(
		and(
			eq(learningInteractionEvents.scopeId, input.personalScopeId),
			coreStore(db) === "d1"
				? personalDecisionHistory
				: sql`scope_kind = 'personal' AND ${decisionHistoryEvent}`,
		),
	).as("personal_history");
	return db
		.select()
		.from(sharedHistory)
		.unionAll(db.select().from(personalHistory))
		.orderBy(desc(sql.identifier("history_occurredAt")))
		.limit(input.limit);
}

/**
 * Server-side reflection read of one organization's events on the given
 * surfaces, every scope included. Personal events are returned for every
 * member: only the reflection workflow (a service actor that writes governed,
 * review-pending memory) may call this — never a user-facing handler, which
 * must use {@link listLearningInteractions} and its personal-scope fence.
 */
function notCorrectedLearningEvent(db: DbQueryClient) {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	return sql`NOT EXISTS (SELECT 1 FROM learning_interaction_events AS correction WHERE correction.organization_id = ${learningInteractionEvents.organizationId} AND correction.actor_id = ${learningInteractionEvents.actorId} AND correction.scope_kind = ${learningInteractionEvents.scopeKind} AND correction.scope_id = ${learningInteractionEvents.scopeId} AND correction.event_kind = 'undone' AND ${jsonRead(db, sql`correction.metadata`, ["learningCorrection"], "boolean")} = ${booleanValue(db, true)} AND ${jsonRead(db, sql`correction.metadata`, ["correctsEventId"])} = ${learningInteractionEvents.id})`;
}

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

function ownedBy(db: DbQueryClient, userId: string | undefined) {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	return userId
		? and(
				eq(learningInteractionEvents.scopeKind, "personal"),
				eq(learningInteractionEvents.scopeId, userId),
			)
		: undefined;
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

/** Rows per INSERT: 18 columns each keeps a statement under D1's 100 bound params. */
const INTERACTION_INSERT_CHUNK = 5;

/**
 * Insert many learning events in one D1 batch, idempotent per
 * (organization, clientEventId): an existing key is skipped, never compared or
 * overwritten. Returns how many rows were new.
 */
export async function recordLearningInteractionsBatch(
	db: DbClient,
	rows: Array<
		Omit<
			typeof d1LearningInteractionEvents.$inferInsert,
			"id" | "createdAt" | "signalClass"
		> & { signalClass?: LearningSignalClass }
	>,
): Promise<{ recorded: number }> {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	if (rows.length === 0) return { recorded: 0 };
	const statements = chunkForBoundParams(
		rows,
		coreStore(db) === "postgres" ? rows.length : INTERACTION_INSERT_CHUNK,
	).map((chunk) =>
		db
			.insert(learningInteractionEvents)
			.values(
				chunk.map((row) => ({
					...row,
					id: crypto.randomUUID(),
					signalClass: row.signalClass ?? "quality",
				})),
			)
			.onConflictDoNothing({
				target: [
					learningInteractionEvents.organizationId,
					learningInteractionEvents.clientEventId,
				],
			})
			.returning({ id: learningInteractionEvents.id }),
	);
	const results = await db.batch(batchNonEmpty(statements));
	return {
		recorded: results.reduce(
			(sum, inserted) => sum + (inserted as unknown[]).length,
			0,
		),
	};
}

/**
 * When one person's events on `surface` happened in the given chats within
 * [from, to], for matching another record of the same turns.
 */
export async function listLearningEventTimesInThreads(
	db: DbClient,
	input: {
		organizationId: string;
		actorId: string;
		surface: string;
		threadIds: string[];
		from: string;
		to: string;
	},
): Promise<Array<{ threadId: string | null; occurredAt: string }>> {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	if (input.threadIds.length === 0) return [];
	return db
		.select({
			threadId: learningInteractionEvents.threadId,
			occurredAt: learningInteractionEvents.occurredAt,
		})
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, input.organizationId),
				eq(learningInteractionEvents.actorId, input.actorId),
				eq(learningInteractionEvents.surface, input.surface),
				// bound-params: one import call carries at most 25 decisions
				inArray(learningInteractionEvents.threadId, input.threadIds),
				gte(learningInteractionEvents.occurredAt, input.from),
				lte(learningInteractionEvents.occurredAt, input.to),
			),
		)
		.limit(1000);
}

export async function getLearningInteractionsByIds(
	db: DbClient,
	organizationId: string,
	ids: string[],
): Promise<LearningInteractionEventRow[]> {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	if (ids.length === 0) return [];
	const rows: LearningInteractionEventRow[] = await db
		.select()
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, organizationId),
				anyIds(db, learningInteractionEvents.id, [...new Set(ids)]),
			),
		);

	return rows;
}
