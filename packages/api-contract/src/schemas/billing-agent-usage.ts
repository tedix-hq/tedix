/**
 * Agent usage schemas: runs, tokens, estimated costs and credits per agent,
 * model and project, as the usage app shows them.
 */

import * as z from "zod";
import { CreditFxRateSchema } from "./billing";
import { creditPoolReadingSchema } from "./runner-providers";
import { RunnerPlanUsageSchema } from "./runner-plan-usage";

export const AGENT_USAGE_ENTRY = "tedix:app/usage";
export const AgentUsagePeriodSchema = z
	.enum(["24h", "7d", "30d", "90d"])
	.describe(
		"The last 24 hours, 7, 30 or 90 days. For the current billing period use get_billing_overview.",
	);
export type AgentUsagePeriod = z.infer<typeof AgentUsagePeriodSchema>;
export const AgentUsageUnpricedCursorSchema = z.object({
	to: z.iso.datetime(),
	startedAt: z.iso.datetime(),
	attemptId: z.string().min(1).max(300),
});
const AgentUsageModelSchema = z.object({
	harness: z.string(),
	model: z.string().nullable(),
});
export const AgentUsageTotalsSchema = z.object({
	runs: z.number().int().nonnegative(),
	unpricedRuns: z.number().int().nonnegative(),
	/** Input plus output tokens; null when no run measured tokens. */
	tokens: z.number().nonnegative().nullable(),
	/** Estimated USD of the priced runs; null when no run is priced. */
	costUsd: z.number().nonnegative().nullable(),
});
const AgentUsageCreditTotalsSchema = AgentUsageTotalsSchema.extend({
	/** Metered Tedix credits. */
	credits: z.number().nonnegative(),
	/** USD value of `credits`; null without a credit exchange rate. */
	creditsUsd: z.number().nonnegative().nullable(),
	/** Provider estimates plus credit value, without counting credit-backed provider costs twice. */
	estimatedUsd: z.number().nonnegative().nullable(),
});
/**
 * `groups` and `credits` totalled by agent, model and bucket as /usage shows
 * them, small enough for a tedi to read whole with `_fields: ["summary"]`.
 */
export const AgentUsageSummarySchema = z.object({
	harnesses: z.array(AgentUsageTotalsSchema.extend({ harness: z.string() })),
	models: z.array(
		AgentUsageTotalsSchema.extend({ model: z.string().nullable() }),
	),
	/** UTC days, or hours for 24h, oldest first. */
	trend: z.array(AgentUsageCreditTotalsSchema.extend({ bucket: z.string() })),
	total: AgentUsageCreditTotalsSchema,
});
/** What Cloudflare billed the platform; null for everyone else. */
export const CloudflareUsageSchema = z.object({
	cloudflare: z
		.object({
			rows: z.array(
				z.object({
					day: z.iso.date(),
					service: z.string(),
					costMicros: z.number().int(),
				}),
			),
			balance: z
				.object({
					remainingCents: z.number().int().nonnegative(),
					originalCents: z.number().int().positive(),
					estimatedRemainingCents: z
						.number()
						.int()
						.nonnegative()
						.nullable()
						.optional(),
				})
				.nullable(),
			incompleteDays: z.array(z.iso.date()).optional(),
			refreshFailed: z.boolean().optional(),
			recentDailyCostMicros: z.number().nullable(),
			workersAi: z
				.object({
					neurons: z.number().nonnegative().nullable(),
					billedMicros: z.number().int().nonnegative(),
					chargedCredits: z.number().int().nonnegative(),
					expectedCredits: z.number().int().nonnegative().nullable(),
				})
				.nullable(),
		})
		.nullable(),
});
export type CloudflareUsage = NonNullable<
	z.infer<typeof CloudflareUsageSchema>["cloudflare"]
>;

export const AgentUsageSchema = z.object({
	from: z.iso.datetime(),
	to: z.iso.datetime(),
	/** Always returned; optional so a reader of an older API still validates. */
	summary: AgentUsageSummarySchema.optional(),
	/** Subset of metered run costs with both cache components recorded. */
	cacheBreakdown: z
		.array(
			z.object({
				model: z.string(),
				cacheReadUsd: z.number().nonnegative(),
				cacheWriteUsd: z.number().nonnegative(),
				runs: z.number().int().positive(),
			}),
		)
		.optional(),
	/** Unpriced run counts across the whole window, independent of pagination. */
	coverage: z
		.array(
			z.object({
				reason: z.string(),
				runs: z.number().int().positive(),
			}),
		)
		.optional(),
	groups: z.array(
		AgentUsageModelSchema.extend({
			bucket: z.string(),
			basis: z.string().nullable(),
			/** Reason shared by all runs in this group, null for priced runs. */
			unpricedReason: z.string().nullable().optional(),
			runs: z.number().int().positive(),
			costUsd: z.number().nonnegative().nullable(),
			/** Portion of `costUsd` backed by Tedix credit reservations. */
			creditBackedCostUsd: z.number().nonnegative().nullable().optional(),
			input: z.number().nonnegative().nullable(),
			output: z.number().nonnegative().nullable(),
			cached: z.number().nonnegative().nullable(),
			cacheEligibleInput: z.number().nonnegative().nullable(),
		}),
	),
	unpriced: z.array(
		AgentUsageModelSchema.extend({
			attemptId: z.string(),
			workItemId: z.string(),
			startedAt: z.string(),
			/** Always returned for unpriced runs; optional for older API responses. */
			reason: z.string().optional(),
		}),
	),
	unpricedNextCursor: AgentUsageUnpricedCursorSchema.optional(),
	/**
	 * The same runs as `groups`, by the project of their Work Item; `projectId`
	 * null is Work filed under no project. Costs sum to the `groups` cost.
	 */
	projects: z.array(
		z.object({
			projectId: z.string().nullable(),
			/** Null when the project row is gone. */
			name: z.string().nullable(),
			runs: z.number().int().positive(),
			unpricedRuns: z.number().int().nonnegative(),
			costUsd: z.number().nonnegative().nullable(),
			costPerCompletedItemUsd: z.number().nonnegative().nullable().optional(),
		}),
	),
	credits: z.array(
		z.object({ bucket: z.string(), credits: z.number().nonnegative() }),
	),
	creditFx: CreditFxRateSchema.nullable(),
	/** Direct Vertex provider estimates; these calls do not debit Tedix credits. */
	vertexImages: z
		.array(
			z.object({
				model: z.string(),
				source: z.string(),
				calls: z.number().int().positive(),
				images: z.number().int().nonnegative(),
				estimatedCostUsd: z.number().nonnegative().nullable(),
				unpricedCalls: z.number().int().nonnegative(),
			}),
		)
		.optional(),
	bedrock: z
		.object({
			calls: z.number().int().positive(),
			tokens: z.number().int().nonnegative(),
			estimatedCostUsd: z.number().nonnegative().nullable(),
			unpricedCalls: z.number().int().nonnegative(),
		})
		.optional(),
	limits: z.record(z.string(), RunnerPlanUsageSchema),
	providerCreditPools: z.array(creditPoolReadingSchema).optional(),
	planMovement: z
		.array(
			z.object({
				provider: z.string(),
				window: z.string(),
				resetAt: z.number(),
				from: z.number(),
				to: z.number(),
				observedPercent: z.number().nonnegative(),
				observedUsd: z.number().nonnegative().nullable(),
				recordedAttemptCostUsd: z.number().nonnegative(),
				unpricedAttempts: z.number().int().nonnegative(),
				unexplainedUsd: z.number().nullable(),
			}),
		)
		.optional(),
	overEstimate: z.array(
		z.object({
			workItemId: z.string(),
			actualUsd: z.number().nonnegative(),
			expectedUsd: z.number().positive(),
		}),
	),
	/** Settled Work Attempts per model in the window, from the routing outcome record. */
	modelOutcomes: z.array(
		z.object({
			model: z.string().nullable(),
			attempts: z.number().int().positive(),
			succeeded: z.number().int().nonnegative(),
			/** `succeeded / attempts`. */
			successRate: z.number().min(0).max(1),
			/** Null when there is no success or one of them has no recorded cost. */
			costPerSuccessUsd: z.number().nonnegative().nullable(),
		}),
	),
});
export type AgentUsage = z.infer<typeof AgentUsageSchema>;
export type AgentUsageSummary = z.infer<typeof AgentUsageSummarySchema>;
