import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, ne, or } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { anyIds } from "../core-store/dialect";
import {
	type LearningInteractionEventRow,
	learningInteractionEvents as d1LearningInteractionEvents,
} from "../schema/learning-feedback";
import {
	type LearningFeedbackAttributionRow,
	type LearningFeedbackMeasurementRow,
	learningFeedbackAttributions as d1LearningFeedbackAttributions,
	learningFeedbackMeasurements as d1LearningFeedbackMeasurements,
} from "../schema/learning-feedback-measurements";
import { prefixedColumns } from "../utils/select";
import { LearningFeedbackIdempotencyConflictError } from "./learning-feedback-errors";

type LearningInteractionKind = LearningInteractionEventRow["eventKind"];
type LearningSubjectKind = LearningFeedbackAttributionRow["subjectKind"];
type LearningMeasurementWindow = LearningFeedbackMeasurementRow["windowKind"];

export type LearningFeedbackSummaryResult = {
	subjectKind: LearningSubjectKind;
	subjectId: string;
	issueKey: string | null;
	attributionCount: number;
	attributedEventCount: number;
	eventKinds: Record<string, number>;
	baseline: LearningFeedbackRateResult | null;
	followup: LearningFeedbackRateResult | null;
	recurrenceRateDelta: number | null;
	improved: boolean | null;
};

export type LearningFeedbackRateResult = {
	measurementId: string;
	attributionId: string;
	windowStart: string;
	windowEnd: string;
	opportunityCount: number;
	recurrenceCount: number;
	successCount: number;
	recurrenceRate: number;
	successRate: number;
};

export async function getLearningMeasurementsByIds(
	db: DbClient,
	organizationId: string,
	ids: string[],
): Promise<LearningFeedbackMeasurementRow[]> {
	const learningFeedbackMeasurements = coreTable(
		db,
		d1LearningFeedbackMeasurements,
	);
	if (ids.length === 0) return [];
	const rows: LearningFeedbackMeasurementRow[] = await db
		.select()
		.from(learningFeedbackMeasurements)
		.where(
			and(
				eq(learningFeedbackMeasurements.organizationId, organizationId),
				anyIds(db, learningFeedbackMeasurements.id, [...new Set(ids)]),
			),
		);

	return rows;
}

export async function recordLearningMeasurement(
	db: DbClient,
	input: {
		organizationId: string;
		clientMeasurementId: string;
		attributionId: string;
		windowKind: LearningMeasurementWindow;
		windowStart: string;
		windowEnd: string;
		opportunityCount: number;
		recurrenceCount: number;
		successCount: number;
		metadata?: Record<string, JsonValue> | null;
	},
): Promise<{
	measurement: LearningFeedbackMeasurementRow;
	duplicate: boolean;
}> {
	const learningFeedbackMeasurements = coreTable(
		db,
		d1LearningFeedbackMeasurements,
	);
	const inserted = await db
		.insert(learningFeedbackMeasurements)
		.values(input)
		.onConflictDoNothing({
			target: [
				learningFeedbackMeasurements.organizationId,
				learningFeedbackMeasurements.clientMeasurementId,
			],
		})
		.returning();
	const insertedRow = inserted[0];
	if (insertedRow) {
		return {
			measurement: insertedRow,
			duplicate: false,
		};
	}

	const rows = await db
		.select()
		.from(learningFeedbackMeasurements)
		.where(
			and(
				eq(learningFeedbackMeasurements.organizationId, input.organizationId),
				eq(
					learningFeedbackMeasurements.clientMeasurementId,
					input.clientMeasurementId,
				),
			),
		)
		.limit(1);
	const existing = rows[0];
	if (!existing) {
		throw new Error("Learning measurement conflict did not resolve to a row");
	}
	if (
		existing.attributionId !== input.attributionId ||
		existing.windowKind !== input.windowKind ||
		existing.windowStart !== input.windowStart ||
		existing.windowEnd !== input.windowEnd ||
		existing.opportunityCount !== input.opportunityCount ||
		existing.recurrenceCount !== input.recurrenceCount ||
		existing.successCount !== input.successCount
	) {
		throw new LearningFeedbackIdempotencyConflictError("measurement");
	}
	return {
		measurement: existing,
		duplicate: true,
	};
}

type SummaryAttribution = LearningFeedbackAttributionRow & {
	eventKind: LearningInteractionKind;
	issueKey: string | null;
};

export function summarizeLearningFeedback(input: {
	subjectKind: LearningSubjectKind;
	subjectId: string;
	issueKey?: string;
	attributions: SummaryAttribution[];
	measurements: LearningFeedbackMeasurementRow[];
}): LearningFeedbackSummaryResult {
	const eventKinds: Record<string, number> = {};
	const eventIds = new Set<string>();
	for (const attribution of input.attributions) {
		if (!eventIds.has(attribution.feedbackEventId)) {
			eventIds.add(attribution.feedbackEventId);
			eventKinds[attribution.eventKind] =
				(eventKinds[attribution.eventKind] ?? 0) + 1;
		}
	}

	const latest = (windowKind: LearningMeasurementWindow) =>
		input.measurements
			.filter((measurement) => measurement.windowKind === windowKind)
			.sort((a, b) => b.windowEnd.localeCompare(a.windowEnd))[0] ?? null;
	const rate = (measurement: LearningFeedbackMeasurementRow | null) =>
		measurement
			? {
					measurementId: measurement.id,
					attributionId: measurement.attributionId,
					windowStart: measurement.windowStart,
					windowEnd: measurement.windowEnd,
					opportunityCount: measurement.opportunityCount,
					recurrenceCount: measurement.recurrenceCount,
					successCount: measurement.successCount,
					recurrenceRate:
						measurement.recurrenceCount / measurement.opportunityCount,
					successRate: measurement.successCount / measurement.opportunityCount,
				}
			: null;
	const baseline = rate(latest("baseline"));
	const followup = rate(latest("followup"));
	const recurrenceRateDelta =
		baseline && followup
			? followup.recurrenceRate - baseline.recurrenceRate
			: null;

	return {
		subjectKind: input.subjectKind,
		subjectId: input.subjectId,
		issueKey: input.issueKey ?? null,
		attributionCount: input.attributions.length,
		attributedEventCount: eventIds.size,
		eventKinds,
		baseline,
		followup,
		recurrenceRateDelta,
		improved: recurrenceRateDelta === null ? null : recurrenceRateDelta < 0,
	};
}

export function validateLearningMeasurementPair(input: {
	baseline: LearningFeedbackMeasurementRow;
	followup: LearningFeedbackMeasurementRow;
	allowedAttributionIds: Set<string>;
}): { valid: boolean; improved: boolean; reason: string | null } {
	if (
		input.baseline.windowKind !== "baseline" ||
		input.followup.windowKind !== "followup"
	) {
		return {
			valid: false,
			improved: false,
			reason: "Measurements must be an explicit baseline/follow-up pair",
		};
	}
	if (input.baseline.attributionId !== input.followup.attributionId) {
		return {
			valid: false,
			improved: false,
			reason: "Baseline and follow-up must belong to one attribution cohort",
		};
	}
	if (!input.allowedAttributionIds.has(input.baseline.attributionId)) {
		return {
			valid: false,
			improved: false,
			reason:
				"Measurement cohort is not attributed to this proposal's evidence",
		};
	}
	if (input.baseline.windowEnd > input.followup.windowStart) {
		return {
			valid: false,
			improved: false,
			reason:
				"Baseline and follow-up windows must be chronological and non-overlapping",
		};
	}
	return {
		valid: true,
		improved:
			input.followup.recurrenceCount / input.followup.opportunityCount <
			input.baseline.recurrenceCount / input.baseline.opportunityCount,
		reason: null,
	};
}

export async function getLearningFeedbackSummary(
	db: DbClient,
	input: {
		organizationId: string;
		tediId?: string;
		personalScopeId?: string | null;
		subjectKind: LearningSubjectKind;
		subjectId: string;
		issueKey?: string;
	},
): Promise<LearningFeedbackSummaryResult> {
	const learningFeedbackAttributions = coreTable(
		db,
		d1LearningFeedbackAttributions,
	);
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	const learningFeedbackMeasurements = coreTable(
		db,
		d1LearningFeedbackMeasurements,
	);
	const conditions = [
		eq(learningFeedbackAttributions.organizationId, input.organizationId),
		eq(learningFeedbackAttributions.subjectKind, input.subjectKind),
		eq(learningFeedbackAttributions.subjectId, input.subjectId),
	];
	if (input.issueKey) {
		conditions.push(eq(learningInteractionEvents.issueKey, input.issueKey));
	}
	if (input.tediId) {
		conditions.push(eq(learningInteractionEvents.tediId, input.tediId));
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

	const joined = await db
		.select({
			attribution: learningFeedbackAttributions,
			eventKind: learningInteractionEvents.eventKind,
			issueKey: learningInteractionEvents.issueKey,
			measurement: prefixedColumns(learningFeedbackMeasurements, "measurement"),
		})
		.from(learningFeedbackAttributions)
		.innerJoin(
			learningInteractionEvents,
			and(
				eq(
					learningInteractionEvents.organizationId,
					learningFeedbackAttributions.organizationId,
				),
				eq(
					learningInteractionEvents.id,
					learningFeedbackAttributions.feedbackEventId,
				),
			),
		)
		.leftJoin(
			learningFeedbackMeasurements,
			and(
				eq(
					learningFeedbackMeasurements.organizationId,
					learningFeedbackAttributions.organizationId,
				),
				eq(
					learningFeedbackMeasurements.attributionId,
					learningFeedbackAttributions.id,
				),
			),
		)
		.where(and(...conditions));

	// Multiple measurement windows still represent a single attribution.
	const attributions = new Map<string, SummaryAttribution>();
	const measurements: LearningFeedbackMeasurementRow[] = [];
	for (const { attribution, eventKind, issueKey, measurement } of joined) {
		attributions.set(attribution.id, { ...attribution, eventKind, issueKey });
		if (measurement?.id != null) measurements.push(measurement);
	}

	return summarizeLearningFeedback({
		subjectKind: input.subjectKind,
		subjectId: input.subjectId,
		issueKey: input.issueKey,
		attributions: [...attributions.values()],
		measurements,
	});
}
