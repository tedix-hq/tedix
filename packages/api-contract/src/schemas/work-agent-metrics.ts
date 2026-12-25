import * as z from "zod";
import { WorkItemKindSchema } from "@tedix/api-contract/schemas/work-item-fields";

/** Counts share a 24-hour start cohort; spend and tokens cover that time window. */
export const AgentScorecardRowSchema = z.object({
	id: z.string(),
	runner: z.string(),
	started: z.number().int().nonnegative(),
	done: z.number().int().nonnegative(),
	failed: z.number().int().nonnegative(),
	durationMs: z.number().nonnegative().nullable(),
	costUsd: z.number().nonnegative().nullable(),
	tokens: z.number().int().nonnegative().nullable(),
});
export const GetAgentScorecardInputSchema = z
	.object({
		projectId: z.uuid().optional(),
		projectIds: z.array(z.uuid()).max(100).optional(),
	})
	.strict();
export const AgentHistoryRowSchema = z.object({
	executor: z.string(),
	model: z.string().nullable(),
	attempts: z.number().int().nonnegative(),
	items: z.number().int().nonnegative(),
	succeeded: z.number().int().nonnegative(),
	landedUnverified: z.number().int().nonnegative(),
	waitingOnUser: z.number().int().nonnegative().default(0),
	failed: z.number().int().nonnegative(),
	cancelled: z.number().int().nonnegative(),
	expired: z.number().int().nonnegative(),
	rejected: z.number().int().nonnegative(),
	unsettled: z.number().int().nonnegative(),
	successRate: z.number().min(0).max(1).nullable(),
	medianSettleMs: z.number().nonnegative().nullable(),
	p90SettleMs: z.number().nonnegative().nullable(),
	attemptsPerItem: z.number().nonnegative(),
	landedItems: z.number().int().nonnegative(),
	costPerLandedItemUsd: z.number().nonnegative().nullable(),
	tokensPerLandedItem: z.number().nonnegative().nullable(),
	reverts: z.number().int().nonnegative().nullable(),
	redCi: z.number().int().nonnegative().nullable(),
	qualityObservedCommits: z.number().int().nonnegative(),
	landedCommits: z.number().int().nonnegative(),
});
export const AgentHistorySchema = z.object({
	observedAt: z.iso.datetime(),
	windows: z.array(
		z.object({
			days: z.union([z.literal(7), z.literal(30)]),
			since: z.iso.datetime(),
			rows: z.array(AgentHistoryRowSchema),
		}),
	),
});
/**
 * One agent's week on one kind of task (the router's size, risk and tags):
 * rates over the items it attempted, time and spend per landed item, the
 * human asks its tasks needed, and landed changes fixed or reverted within
 * 7 days. null means unknown, never zero.
 */
export const AgentKindScorecardRowSchema = z.object({
	executor: z.string(),
	model: z.string().nullable(),
	size: z.string().nullable(),
	risk: z.string().nullable(),
	tags: z.array(z.string()),
	items: z.number().int().nonnegative(),
	attempts: z.number().int().nonnegative(),
	landedItems: z.number().int().nonnegative(),
	landedRate: z.number().min(0).max(1).nullable(),
	verifiedRate: z.number().min(0).max(1).nullable(),
	firstAttemptLandedRate: z.number().min(0).max(1).nullable(),
	medianTimeToLandMs: z.number().nonnegative().nullable(),
	tokensPerLanded: z.number().nonnegative().nullable(),
	costPerLandedUsd: z.number().nonnegative().nullable(),
	humanInterventions: z.number().int().nonnegative(),
	fixedOrRevertedWithin7d: z.number().int().nonnegative().nullable(),
});
export const AgentWeeklyScorecardSchema = z.object({
	observedAt: z.iso.datetime(),
	since: z.iso.datetime(),
	rows: z.array(AgentKindScorecardRowSchema),
});
/** Activity for runs started in the last 24 hours, as of the scorecard read. */
export const DailyAgentScorecardRowSchema = z.object({
	agent: z.string(),
	runs: z.number().int().nonnegative(),
	finished: z.number().int().nonnegative(),
	failed: z.number().int().nonnegative(),
	model: z.string().nullable(),
});
export const GetAgentScorecardResultSchema = z.object({
	daily: z.array(DailyAgentScorecardRowSchema).optional(),
	history: AgentHistorySchema.optional(),
	weekly: AgentWeeklyScorecardSchema.optional(),
	tedis: z.array(AgentScorecardRowSchema),
	localMetrics: z.array(
		z.object({
			attemptId: z.string(),
			telemetryStartedAt: z.string().nullable(),
			inputTokens: z.number().nullable(),
			outputTokens: z.number().nullable(),
			costUsd: z.number().nullable(),
		}),
	),
});

/**
 * One bucket of settled Attempts grouped by task kind and the settings the
 * routing decision produced (tool, model, effort). Rates divide by the
 * bucket's attempts; null means no succeeded Attempt to divide by.
 */
export const AttemptOutcomeSummaryRowSchema = z.object({
	workKind: WorkItemKindSchema,
	tool: z.string().nullable(),
	model: z.string().nullable(),
	effort: z.string().nullable(),
	attempts: z.number().int().nonnegative(),
	succeeded: z.number().int().nonnegative(),
	landedUnverified: z.number().int().nonnegative(),
	waitingOnUser: z.number().int().nonnegative(),
	failed: z.number().int().nonnegative(),
	rejected: z.number().int().nonnegative(),
	cancelled: z.number().int().nonnegative(),
	expired: z.number().int().nonnegative(),
	reworked: z
		.number()
		.int()
		.nonnegative()
		.describe(
			"Attempts that handed in a result a later Attempt had to redo. A retry after a run that broke or expired is not counted.",
		),
	decidedByClef: z.number().int().nonnegative(),
	decidedByRules: z.number().int().nonnegative(),
	decidedByExplore: z.number().int().nonnegative(),
	tokensIn: z.number().int().nonnegative(),
	tokensOut: z.number().int().nonnegative(),
	costUsd: z
		.number()
		.nonnegative()
		.nullable()
		.describe("Null for agents and for people without billing access."),
	successRate: z.number().min(0).max(1),
	landedRate: z.number().min(0).max(1),
	reworkRate: z.number().min(0).max(1),
	costPerSuccessUsd: z.number().nonnegative().nullable(),
	timePerSuccessMs: z.number().nonnegative().nullable(),
	roundsPerSuccess: z.number().positive().nullable(),
	pricedAttempts: z.number().int().nonnegative(),
	personWaitSamples: z.number().int().nonnegative(),
	averagePersonWaitSeconds: z.number().nonnegative().nullable(),
});
export const GetAttemptOutcomeSummaryInputSchema = z
	.object({
		projectId: z.uuid().optional(),
		workKind: WorkItemKindSchema.optional(),
		since: z.iso.datetime().optional(),
		until: z.iso.datetime().optional(),
		limit: z.number().int().min(1).max(1000).optional(),
		includeCostVariance: z
			.boolean()
			.optional()
			.describe(
				"Include the preceding seven days of Work cost variance if no start is provided.",
			),
	})
	.strict();

const WorkCostVarianceDimensionsSchema = z.object({
	workKind: WorkItemKindSchema,
	agent: z.string().nullable(),
	model: z.string().nullable(),
});
const WorkCostVarianceTotalsSchema = z.object({
	attempts: z.number().int().nonnegative(),
	unpricedAttempts: z.number().int().nonnegative(),
	actualCostMicros: z.number().int().nonnegative().nullable(),
	expectedCostMicros: z.number().int().nonnegative().nullable(),
	variance: z
		.number()
		.nonnegative()
		.nullable()
		.describe(
			"Ratio of actual to expected cost for Attempts that have both an actual cost and a positive estimate.",
		),
});
export const GetAttemptOutcomeSummaryResultSchema = z.object({
	observedAt: z.iso.datetime(),
	rows: z.array(AttemptOutcomeSummaryRowSchema),
	costVariance: z
		.object({
			since: z.iso.datetime(),
			until: z.iso.datetime(),
			byAgentAndModel: z.array(
				WorkCostVarianceDimensionsSchema.extend(
					WorkCostVarianceTotalsSchema.shape,
				),
			),
			byAgentAndModelTruncated: z.boolean(),
			worstWorkItems: z.array(
				WorkCostVarianceTotalsSchema.extend({
					workItemId: z.uuid(),
					alertLimitMicros: z.number().int().nonnegative(),
					overAlertMicros: z.number().int().positive(),
				}),
			),
			unpricedAttempts: z.array(
				WorkCostVarianceDimensionsSchema.extend({
					workItemId: z.uuid(),
					attemptId: z.uuid(),
				}),
			),
			unpricedAttemptsTruncated: z.boolean(),
		})
		.optional(),
});
