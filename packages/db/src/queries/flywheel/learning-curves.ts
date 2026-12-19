import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreStore } from "../../core-store/dialect";
import {
	type FlywheelAccess,
	type LearningCurveCohort,
	learningCurveRawEpisodes,
} from "./learning-curve-episodes";
import {
	type LearningCurvePoint,
	mergeLearningCurvePoints,
} from "./learning-curve-points";
import {
	buildLearningCurveAlerts,
	LEARNING_TREND_THRESHOLDS,
	type LearningCurveRegressionAlert,
} from "./learning-curve-regression-alerts";

function rate(count: number, total: number): number {
	if (total <= 0) return 0;
	return Math.min(1, Math.round((count / total) * 1000) / 1000);
}

export interface TaskTypeLearningCurve {
	cohort: LearningCurveCohort;
	taskType: string;
	totalEpisodes: number;
	points: LearningCurvePoint[];
	baseline: LearningCurvePoint | null;
	recent: LearningCurvePoint | null;
	direction: "improved" | "regressed" | "flat" | "insufficient_data";
}

export interface LearningCurvesReport {
	tediId: string;
	orgId: string;
	windowDays: number;
	cohort: "all" | LearningCurveCohort;
	since: string;
	generatedAt: string;
	curves: TaskTypeLearningCurve[];
	alerts: LearningCurveRegressionAlert[];
	pagination: {
		offset: number;
		limit: number;
		totalTaskTypes: number;
		nextOffset: number | null;
	};
	summary: {
		taskTypeCount: number;
		episodeCount: number;
		improvingTaskTypes: number;
		regressingTaskTypes: number;
		alertCount: number;
		cohortCounts: Record<LearningCurveCohort, number>;
	};
}

type LearningCurveAggregateRow = {
	cohort: LearningCurveCohort;
	taskType: string;
	totalEpisodes: number;
	totalTaskTypes: number;
	phase: "baseline" | "recent";
	fromEpisode: number;
	cumulativeEpisodes: number;
	episodeCount: number;
	successes: number;
	steps: number;
	durationMs: number;
	durationSamples: number;
	tokenCost: number;
	tokenCostSamples: number;
	workItemLinks: number;
};

function roundedAverage(total: number, count: number): number | null {
	if (count <= 0) return null;
	return Math.round((total / count) * 100) / 100;
}

export async function getTaskTypeLearningCurves(
	db: DbClient,
	access: FlywheelAccess,
	options: {
		windowDays?: number;
		minEpisodes?: number;
		maxPointsPerTask?: number;
		limit?: number;
		offset?: number;
		cohort?: "all" | LearningCurveCohort;
	} = {},
): Promise<LearningCurvesReport> {
	const windowDays = Math.min(Math.max(options.windowDays ?? 30, 7), 180);
	const minEpisodes = Math.min(Math.max(options.minEpisodes ?? 4, 2), 100);
	const maxPointsPerTask = Math.min(
		Math.max(options.maxPointsPerTask ?? 20, 2),
		50,
	);
	const pointsPerPhase = Math.max(1, Math.floor(maxPointsPerTask / 2));
	const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
	const offset = Math.max(options.offset ?? 0, 0);
	const cohort = options.cohort ?? "all";
	const since = new Date(
		Date.now() - windowDays * 24 * 60 * 60 * 1000,
	).toISOString();
	const rawEpisodes = db
		.$with("raw_episodes")
		.as(learningCurveRawEpisodes(access, since, db));
	const filtered = db.$with("filtered_episodes").as(
		db
			.select()
			.from(rawEpisodes)
			.where(cohort === "all" ? undefined : eq(rawEpisodes.cohort, cohort)),
	);
	const taskTypes = db.$with("task_types").as(
		db
			.select({
				cohort: filtered.cohort,
				taskType: filtered.taskType,
				totalEpisodes: sql<number>`count(*)`.as("totalEpisodes"),
			})
			.from(filtered)
			.groupBy(filtered.cohort, filtered.taskType)
			.having(sql`count(*) >= ${minEpisodes}`),
	);
	const eligibleTypes = db.$with("eligible_types").as(
		db
			.select({
				cohort: taskTypes.cohort,
				taskType: taskTypes.taskType,
				totalEpisodes: taskTypes.totalEpisodes,
				totalTaskTypes: sql<number>`count(*) OVER ()`.as("totalTaskTypes"),
			})
			.from(taskTypes)
			.orderBy(
				desc(taskTypes.totalEpisodes),
				asc(taskTypes.cohort),
				asc(taskTypes.taskType),
			),
	);
	const selectedTypes = db
		.$with("selected_types")
		.as(db.select().from(eligibleTypes).limit(limit).offset(offset));
	const ranked = db.$with("ranked").as(
		db
			.select({
				outcomeStatus: filtered.outcomeStatus,
				cohort: filtered.cohort,
				taskType: filtered.taskType,
				durationMs: filtered.durationMs,
				steps: filtered.steps,
				tokenCost: filtered.tokenCost,
				workItemLinked: filtered.workItemLinked,
				totalEpisodes: selectedTypes.totalEpisodes,
				totalTaskTypes: selectedTypes.totalTaskTypes,
				episodeNumber: sql<number>`row_number() OVER (
					PARTITION BY ${filtered.cohort}, ${filtered.taskType} ORDER BY ${filtered.createdAt}, ${filtered.id}
				)`.as("episodeNumber"),
			})
			.from(filtered)
			.innerJoin(
				selectedTypes,
				and(
					eq(selectedTypes.cohort, filtered.cohort),
					eq(selectedTypes.taskType, filtered.taskType),
				),
			),
	);
	const phased = db.$with("phased").as(
		db
			.select({
				outcomeStatus: ranked.outcomeStatus,
				cohort: ranked.cohort,
				taskType: ranked.taskType,
				durationMs: ranked.durationMs,
				steps: ranked.steps,
				tokenCost: ranked.tokenCost,
				workItemLinked: ranked.workItemLinked,
				totalEpisodes: ranked.totalEpisodes,
				totalTaskTypes: ranked.totalTaskTypes,
				episodeNumber: ranked.episodeNumber,
				phase: sql<
					"baseline" | "recent"
				>`CASE WHEN ${ranked.episodeNumber} <= ${ranked.totalEpisodes} / 2.0
					THEN 'baseline' ELSE 'recent' END`.as("phase"),
			})
			.from(ranked),
	);
	const phaseRanked = db.$with("phase_ranked").as(
		db
			.select({
				outcomeStatus: phased.outcomeStatus,
				cohort: phased.cohort,
				taskType: phased.taskType,
				durationMs: phased.durationMs,
				steps: phased.steps,
				tokenCost: phased.tokenCost,
				workItemLinked: phased.workItemLinked,
				totalEpisodes: phased.totalEpisodes,
				totalTaskTypes: phased.totalTaskTypes,
				episodeNumber: phased.episodeNumber,
				phase: phased.phase,
				phaseEpisodeNumber: sql<number>`row_number() OVER (
					PARTITION BY ${phased.cohort}, ${phased.taskType}, ${phased.phase} ORDER BY ${phased.episodeNumber}
				)`.as("phaseEpisodeNumber"),
				phaseEpisodes:
					sql<number>`count(*) OVER (PARTITION BY ${phased.cohort}, ${phased.taskType}, ${phased.phase})`.as(
						"phaseEpisodes",
					),
			})
			.from(phased),
	);
	const cumulativeEpisodes = sql<number>`max(${phaseRanked.episodeNumber})`.as(
		"cumulativeEpisodes",
	);
	const rows: LearningCurveAggregateRow[] = await db
		.with(
			rawEpisodes,
			filtered,
			taskTypes,
			eligibleTypes,
			selectedTypes,
			ranked,
			phased,
			phaseRanked,
		)
		.select({
			cohort: phaseRanked.cohort,
			taskType: phaseRanked.taskType,
			// Constant per task type; Postgres needs them aggregated.
			totalEpisodes:
				coreStore(db) === "postgres"
					? sql<number>`max(${phaseRanked.totalEpisodes})`.as("totalEpisodes")
					: phaseRanked.totalEpisodes,
			totalTaskTypes:
				coreStore(db) === "postgres"
					? sql<number>`max(${phaseRanked.totalTaskTypes})`.as("totalTaskTypes")
					: phaseRanked.totalTaskTypes,
			phase: phaseRanked.phase,
			fromEpisode: sql<number>`min(${phaseRanked.episodeNumber})`.as(
				"fromEpisode",
			),
			cumulativeEpisodes,
			episodeCount: sql<number>`count(*)`.as("episodeCount"),
			successes:
				sql<number>`sum(CASE WHEN ${phaseRanked.outcomeStatus} = 'success' THEN 1 ELSE 0 END)`.as(
					"successes",
				),
			steps: sql<number>`sum(${phaseRanked.steps})`.as("steps"),
			durationMs: sql<number>`coalesce(sum(${phaseRanked.durationMs}), 0)`.as(
				"durationMs",
			),
			durationSamples:
				sql<number>`sum(CASE WHEN ${phaseRanked.durationMs} IS NOT NULL THEN 1 ELSE 0 END)`.as(
					"durationSamples",
				),
			tokenCost: sql<number>`coalesce(sum(${phaseRanked.tokenCost}), 0)`.as(
				"tokenCost",
			),
			tokenCostSamples:
				sql<number>`sum(CASE WHEN ${phaseRanked.tokenCost} IS NOT NULL THEN 1 ELSE 0 END)`.as(
					"tokenCostSamples",
				),
			workItemLinks: sql<number>`sum(${phaseRanked.workItemLinked})`.as(
				"workItemLinks",
			),
		})
		.from(phaseRanked)
		.groupBy(
			phaseRanked.cohort,
			phaseRanked.taskType,
			phaseRanked.phase,
			sql`CAST((${phaseRanked.phaseEpisodeNumber} - 1) * ${pointsPerPhase} / ${phaseRanked.phaseEpisodes} AS INTEGER)`,
		)
		.orderBy(phaseRanked.cohort, phaseRanked.taskType, cumulativeEpisodes);
	const pointsByTaskType = new Map<string, LearningCurvePoint[]>();
	const totalEpisodesByTaskType = new Map<string, number>();
	const taskIdentity = new Map<
		string,
		{ cohort: LearningCurveCohort; taskType: string }
	>();
	for (const raw of rows) {
		const key = `${raw.cohort}\u0000${raw.taskType}`;
		const episodeCount = Number(raw.episodeCount);
		const point: LearningCurvePoint = {
			phase: raw.phase,
			fromEpisode: Number(raw.fromEpisode),
			cumulativeEpisodes: Number(raw.cumulativeEpisodes),
			episodeCount,
			successRate: rate(Number(raw.successes), episodeCount),
			averageSteps: roundedAverage(Number(raw.steps), episodeCount) ?? 0,
			averageDurationMs: roundedAverage(
				Number(raw.durationMs),
				Number(raw.durationSamples),
			),
			durationSamples: Number(raw.durationSamples),
			averageTokenCost: roundedAverage(
				Number(raw.tokenCost),
				Number(raw.tokenCostSamples),
			),
			tokenCostSamples: Number(raw.tokenCostSamples),
			workItemLinkRate: rate(Number(raw.workItemLinks), episodeCount),
		};
		const points = pointsByTaskType.get(key) ?? [];
		points.push(point);
		pointsByTaskType.set(key, points);
		totalEpisodesByTaskType.set(key, Number(raw.totalEpisodes));
		taskIdentity.set(key, { cohort: raw.cohort, taskType: raw.taskType });
	}
	const curves: TaskTypeLearningCurve[] = [];
	const alerts: LearningCurveRegressionAlert[] = [];
	for (const [key, points] of pointsByTaskType) {
		const identity = taskIdentity.get(key);
		if (!identity) continue;
		const { cohort: curveCohort, taskType } = identity;
		const baseline = mergeLearningCurvePoints(points, "baseline");
		const recent = mergeLearningCurvePoints(points, "recent");
		const taskAlerts = buildLearningCurveAlerts(
			curveCohort,
			taskType,
			baseline,
			recent,
		);
		alerts.push(...taskAlerts);
		const improved = Boolean(
			baseline &&
			recent &&
			(recent.successRate >=
				baseline.successRate + LEARNING_TREND_THRESHOLDS.successGain ||
				recent.averageSteps <=
					baseline.averageSteps *
						LEARNING_TREND_THRESHOLDS.improvementShrinkFactor ||
				(recent.averageDurationMs !== null &&
					baseline.averageDurationMs !== null &&
					recent.averageDurationMs <=
						baseline.averageDurationMs *
							LEARNING_TREND_THRESHOLDS.improvementShrinkFactor) ||
				(recent.averageTokenCost !== null &&
					baseline.averageTokenCost !== null &&
					recent.averageTokenCost <=
						baseline.averageTokenCost *
							LEARNING_TREND_THRESHOLDS.improvementShrinkFactor)),
		);
		curves.push({
			cohort: curveCohort,
			taskType,
			totalEpisodes: totalEpisodesByTaskType.get(key) ?? 0,
			points,
			baseline,
			recent,
			direction:
				!baseline || !recent
					? "insufficient_data"
					: taskAlerts.length > 0
						? "regressed"
						: improved
							? "improved"
							: "flat",
		});
	}
	const totalTaskTypes = Number(rows[0]?.totalTaskTypes ?? curves.length);
	const episodeCount = curves.reduce(
		(sum, curve) => sum + curve.totalEpisodes,
		0,
	);
	return {
		tediId: access.tediId,
		orgId: access.orgId,
		windowDays,
		cohort,
		since,
		generatedAt: new Date().toISOString(),
		curves,
		alerts,
		pagination: {
			offset,
			limit,
			totalTaskTypes,
			nextOffset:
				offset + curves.length < totalTaskTypes ? offset + curves.length : null,
		},
		summary: {
			taskTypeCount: curves.length,
			episodeCount,
			improvingTaskTypes: curves.filter(
				(curve) => curve.direction === "improved",
			).length,
			regressingTaskTypes: curves.filter(
				(curve) => curve.direction === "regressed",
			).length,
			alertCount: alerts.length,
			cohortCounts: {
				organic: curves
					.filter((curve) => curve.cohort === "organic")
					.reduce((sum, curve) => sum + curve.totalEpisodes, 0),
				operator: curves
					.filter((curve) => curve.cohort === "operator")
					.reduce((sum, curve) => sum + curve.totalEpisodes, 0),
				scheduled_dogfood: curves
					.filter((curve) => curve.cohort === "scheduled_dogfood")
					.reduce((sum, curve) => sum + curve.totalEpisodes, 0),
			},
		},
	};
}
