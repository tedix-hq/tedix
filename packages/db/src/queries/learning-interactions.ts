import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, desc, eq, gte, inArray, lte, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { learningInteractionEvents } from "../schema-pg/tables/evaluations";
import {
	decisionHistoryEvent,
	sharedDecisionHistory,
} from "../schema/decision-history-predicates";
import { prefixedColumns } from "../utils/select";
import { LearningFeedbackIdempotencyConflictError } from "./learning-feedback-errors";
import * as readers from "./learning-interaction-readers";

type LearningInteractionEventRow =
	typeof learningInteractionEvents.$inferSelect;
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

/** Reflection-only: one organization's shared decisions, by who answered. */
export function listTeamDecisionsForReflection(
	db: DbClient,
	input: Parameters<typeof readers.listTeamDecisionsForReflection>[1],
): Promise<LearningInteractionEventRow[]> {
	return readers.listTeamDecisionsForReflection(db, input);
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
 * Each half uses the predicate of its partial index and stops at `limit`.
 */
export function buildDecisionLearningHistoryStatement(
	db: DbQueryClient,
	input: {
		organizationId: string;
		personalScopeId: string | null;
		limit: number;
	},
) {
	const newest = (history: SQL | undefined) =>
		db
			.select(prefixedColumns(learningInteractionEvents, "history"))
			.from(learningInteractionEvents)
			.where(
				and(
					eq(learningInteractionEvents.organizationId, input.organizationId),
					history,
				),
			)
			.orderBy(desc(learningInteractionEvents.occurredAt))
			.limit(input.limit);
	const shared = newest(sharedDecisionHistory);
	if (!input.personalScopeId) return shared;
	const sharedHistory = shared.as("shared_history");
	const personalHistory = newest(
		and(
			eq(learningInteractionEvents.scopeId, input.personalScopeId),
			sql`scope_kind = 'personal' AND ${decisionHistoryEvent}`,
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
 * Insert many learning events, idempotent per
 * (organization, clientEventId): an existing key is skipped, never compared or
 * overwritten. Returns how many rows were new.
 */
export async function recordLearningInteractionsBatch(
	db: DbClient,
	rows: Array<
		Omit<
			typeof learningInteractionEvents.$inferInsert,
			"id" | "createdAt" | "signalClass"
		> & { signalClass?: LearningSignalClass }
	>,
): Promise<{ recorded: number }> {
	if (rows.length === 0) return { recorded: 0 };
	const inserted = await db
		.insert(learningInteractionEvents)
		.values(
			rows.map((row) => ({
				...row,
				signalClass: row.signalClass ?? "quality",
			})),
		)
		.onConflictDoNothing({
			target: [
				learningInteractionEvents.organizationId,
				learningInteractionEvents.clientEventId,
			],
		})
		.returning({ id: learningInteractionEvents.id });
	return { recorded: inserted.length };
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
	if (ids.length === 0) return [];
	const rows: LearningInteractionEventRow[] = await db
		.select()
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, organizationId),
				sql`${learningInteractionEvents.id} = ANY(${sql.param(ids)}::text[])`,
			),
		);

	return rows;
}
