import * as z from "zod";

const LearningCurvePointSchema = z.object({
	phase: z.enum(["baseline", "recent"]),
	fromEpisode: z.number(),
	cumulativeEpisodes: z.number(),
	episodeCount: z.number(),
	successRate: z.number(),
	averageSteps: z.number(),
	averageDurationMs: z.number().nullable(),
	durationSamples: z.number(),
	averageTokenCost: z.number().nullable(),
	tokenCostSamples: z.number(),
	workItemLinkRate: z.number(),
});

const LearningCurveRegressionAlertSchema = z.object({
	cohort: z.enum(["organic", "operator", "scheduled_dogfood"]),
	taskType: z.string(),
	metric: z.enum(["success_rate", "steps", "duration", "token_cost"]),
	severity: z.enum(["warning", "critical"]),
	baseline: z.number(),
	recent: z.number(),
	delta: z.number(),
	message: z.string(),
});

const LearningCurvesSummarySchema = z.object({
	taskTypeCount: z.number(),
	episodeCount: z.number(),
	improvingTaskTypes: z.number(),
	regressingTaskTypes: z.number(),
	alertCount: z.number(),
	cohortCounts: z.object({
		organic: z.number(),
		operator: z.number(),
		scheduled_dogfood: z.number(),
	}),
});

export const LearningCurvesReportSchema = z.object({
	tediId: z.string(),
	orgId: z.string(),
	windowDays: z.number(),
	cohort: z.enum(["all", "organic", "operator", "scheduled_dogfood"]),
	since: z.string(),
	generatedAt: z.string(),
	curves: z.array(
		z.object({
			cohort: z.enum(["organic", "operator", "scheduled_dogfood"]),
			taskType: z.string(),
			totalEpisodes: z.number(),
			points: z.array(LearningCurvePointSchema),
			baseline: LearningCurvePointSchema.nullable(),
			recent: LearningCurvePointSchema.nullable(),
			direction: z.enum(["improved", "regressed", "flat", "insufficient_data"]),
		}),
	),
	alerts: z.array(LearningCurveRegressionAlertSchema),
	pagination: z.object({
		offset: z.number(),
		limit: z.number(),
		totalTaskTypes: z.number(),
		nextOffset: z.number().nullable(),
	}),
	summary: LearningCurvesSummarySchema,
});

const ReferenceClassMetricSchema = z.object({
	/** Interpolated median over available samples; null when none */
	median: z.number().nullable(),
	/** Nearest-rank 80th percentile; null when no samples */
	p80: z.number().nullable(),
	samples: z.number(),
});

export const ReferenceClassEstimateSchema = z.object({
	taskType: z.string(),
	windowDays: z.number(),
	since: z.string(),
	generatedAt: z.string(),
	episodeCount: z.number(),
	successRate: z.number(),
	durationMs: ReferenceClassMetricSchema,
	toolCallCount: ReferenceClassMetricSchema,
	/** First-half vs second-half comparison (learning-curve convention) */
	trend: z.enum(["improving", "flat", "regressing", "insufficient_data"]),
	/** reference_class once ≥3 episodes exist in the window */
	verdict: z.enum(["reference_class", "insufficient_data"]),
});
