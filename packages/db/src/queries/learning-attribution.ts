import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { anyIds, coreStore } from "../core-store/dialect";
import {
	type LearningFeedbackAttributionRow,
	learningFeedbackAttributions as d1LearningFeedbackAttributions,
} from "../schema/learning-feedback-measurements";
import { batchNonEmpty, chunkForBoundParams } from "../utils/batch";
import { LearningFeedbackIdempotencyConflictError } from "./learning-feedback-errors";

type LearningChangeKind = LearningFeedbackAttributionRow["changeKind"];
type LearningSubjectKind = LearningFeedbackAttributionRow["subjectKind"];

export async function attributeLearningFeedback(
	db: DbClient,
	input: {
		organizationId: string;
		clientAttributionId: string;
		feedbackEventIds: string[];
		subjectKind: LearningSubjectKind;
		subjectId: string;
		changeKind: LearningChangeKind;
		rationale?: string | null;
		evidenceRefs: string[];
		metadata?: Record<string, JsonValue> | null;
		occurredAt: string;
	},
): Promise<{
	attributions: LearningFeedbackAttributionRow[];
	created: number;
	duplicates: number;
}> {
	const learningFeedbackAttributions = coreTable(
		db,
		d1LearningFeedbackAttributions,
	);
	if (input.feedbackEventIds.length === 0)
		return { attributions: [], created: 0, duplicates: 0 };
	const values = input.feedbackEventIds.map((feedbackEventId) => ({
		organizationId: input.organizationId,
		clientAttributionId: input.clientAttributionId,
		feedbackEventId,
		subjectKind: input.subjectKind,
		subjectId: input.subjectId,
		changeKind: input.changeKind,
		rationale: input.rationale,
		evidenceRefs: input.evidenceRefs,
		metadata: input.metadata,
		occurredAt: input.occurredAt,
	}));
	const writes = chunkForBoundParams(
		values,
		coreStore(db) === "postgres" ? values.length : 5,
	).map((chunk) =>
		db
			.insert(learningFeedbackAttributions)
			.values(chunk)
			.onConflictDoNothing()
			.returning(),
	);
	const inserted = (await db.batch(batchNonEmpty(writes))).flat();

	const rows: LearningFeedbackAttributionRow[] = await db
		.select()
		.from(learningFeedbackAttributions)
		.where(
			and(
				eq(learningFeedbackAttributions.organizationId, input.organizationId),
				eq(
					learningFeedbackAttributions.clientAttributionId,
					input.clientAttributionId,
				),
				anyIds(db, learningFeedbackAttributions.feedbackEventId, [
					...new Set(input.feedbackEventIds),
				]),
			),
		);

	// Preserve attribution ordering independently of the store planner.
	rows.sort((a, b) => a.feedbackEventId.localeCompare(b.feedbackEventId));
	if (
		rows.some(
			(row) =>
				row.subjectKind !== input.subjectKind ||
				row.subjectId !== input.subjectId ||
				row.changeKind !== input.changeKind,
		)
	) {
		throw new LearningFeedbackIdempotencyConflictError("attribution");
	}

	return {
		attributions: rows,
		created: inserted.length,
		duplicates: input.feedbackEventIds.length - inserted.length,
	};
}

export async function getLearningAttributionById(
	db: DbClient,
	organizationId: string,
	id: string,
): Promise<LearningFeedbackAttributionRow | null> {
	const learningFeedbackAttributions = coreTable(
		db,
		d1LearningFeedbackAttributions,
	);
	const rows = await db
		.select()
		.from(learningFeedbackAttributions)
		.where(
			and(
				eq(learningFeedbackAttributions.organizationId, organizationId),
				eq(learningFeedbackAttributions.id, id),
			),
		)
		.limit(1);
	return rows[0] ?? null;
}

export async function getLearningAttributionsForEvents(
	db: DbClient,
	input: {
		organizationId: string;
		feedbackEventIds: string[];
		subjectKind: LearningSubjectKind;
		subjectId: string;
	},
): Promise<LearningFeedbackAttributionRow[]> {
	const learningFeedbackAttributions = coreTable(
		db,
		d1LearningFeedbackAttributions,
	);
	if (input.feedbackEventIds.length === 0) return [];
	const rows: LearningFeedbackAttributionRow[] = await db
		.select()
		.from(learningFeedbackAttributions)
		.where(
			and(
				eq(learningFeedbackAttributions.organizationId, input.organizationId),
				anyIds(db, learningFeedbackAttributions.feedbackEventId, [
					...new Set(input.feedbackEventIds),
				]),
				eq(learningFeedbackAttributions.subjectKind, input.subjectKind),
				eq(learningFeedbackAttributions.subjectId, input.subjectId),
			),
		);

	return rows;
}
