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

const StrategyMapLagPointSchema = z.object({
	/** Lag in days: leading(t) vs lagging(t + lag) */
	lag: z.number(),
	/** Pearson r at this lag; null when undefined (constant series / <2 pairs) */
	correlation: z.number().nullable(),
	/** Paired daily buckets (both rates defined) at this lag */
	n: z.number(),
});

const StrategyMapHypothesisSchema = z.object({
	key: z.enum([
		"skill_reuse_to_decision_success",
		"linked_episodes_to_completion_quality",
		"consolidation_to_citation",
	]),
	leading: z.string(),
	lagging: z.string(),
	/** Strategy-map stage transition this hypothesis tests */
	chain: z.string(),
	bestLag: z.number().nullable(),
	correlation: z.number().nullable(),
	n: z.number(),
	/** Lags swept — bestLag is a best-of-lagsTested pick (selection bias). */
	lagsTested: z.number(),
	/**
	 * Effect-size floor r had to clear at the selected lag:
	 * max(supportThreshold, sqrt(4 + 2*ln(lagsTested))/sqrt(n)). Null when no
	 * lag qualified.
	 */
	supportFloor: z.number().nullable(),
	/** Why the floor exceeds the flat supportThreshold. */
	selectionBiasNote: z.string(),
	verdict: z.enum(["supported", "unsupported", "insufficient_data"]),
	lags: z.array(StrategyMapLagPointSchema),
});

export const StrategyMapValidationSchema = z.object({
	tediId: z.string(),
	orgId: z.string(),
	windowDays: z.number(),
	maxLagDays: z.number(),
	since: z.string(),
	generatedAt: z.string(),
	bucketCount: z.number(),
	minPairedBuckets: z.number(),
	supportThreshold: z.number(),
	hypotheses: z.array(StrategyMapHypothesisSchema),
	summary: z.object({
		supported: z.number(),
		unsupported: z.number(),
		insufficientData: z.number(),
	}),
});
