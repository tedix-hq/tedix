import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, desc, eq, gte, inArray, lte, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { anyIds, coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	decisionHistoryEvent,
	personalDecisionHistory,
	sharedDecisionHistory,
} from "../schema/decision-history-predicates";
import {
	type LearningInteractionEventRow,
	learningInteractionEvents as d1LearningInteractionEvents,
} from "../schema/learning-feedback";
import { batchNonEmpty, chunkForBoundParams } from "../utils/batch";
import { prefixedColumns } from "../utils/select";
import { LearningFeedbackIdempotencyConflictError } from "./learning-feedback-errors";
import * as readers from "./learning-interaction-readers";

type LearningInteractionKind = LearningInteractionEventRow["eventKind"];
type LearningScopeKind = LearningInteractionEventRow["scopeKind"];
type LearningSignalClass = LearningInteractionEventRow["signalClass"];

export type LearningOwnerSummary = readers.LearningOwnerSummary;

// Keep the existing query entry points stable for callers.
export function listLearningInteractions(
	db: DbClient,
	input: Parameters<typeof readers.listLearningInteractions>[1],
): Promise<LearningInteractionEventRow[]> {
	return readers.listLearningInteractions(db, input);
}

/**
 * Reflection-only: includes personal events for every member of the
 * organization. User-facing handlers must use {@link listLearningInteractions}.
 */
export function listLearningInteractionsForReflection(
	db: DbClient,
	input: Parameters<typeof readers.listLearningInteractionsForReflection>[1],
): Promise<LearningInteractionEventRow[]> {
	return readers.listLearningInteractionsForReflection(db, input);
}

/** Factory weight job only: includes verdicts from every reviewer. */
export function listFactoryVerdictEvents(
	db: DbClient,
	input: Parameters<typeof readers.listFactoryVerdictEvents>[1],
): Promise<LearningInteractionEventRow[]> {
	return readers.listFactoryVerdictEvents(db, input);
}

/** Reflection-only: summarizes personal event history across owners. */
export function listLearningOwnersForReflection(
	db: DbClient,
	input: Parameters<typeof readers.listLearningOwnersForReflection>[1],
): Promise<LearningOwnerSummary[]> {
	return readers.listLearningOwnersForReflection(db, input);
}

/** Reflection-only: reads a page of personal events for the supplied owner. */
export function listOwnerLearningInteractionsPage(
	db: DbClient,
	input: Parameters<typeof readers.listOwnerLearningInteractionsPage>[1],
): Promise<LearningInteractionEventRow[]> {
	return readers.listOwnerLearningInteractionsPage(db, input);
}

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
