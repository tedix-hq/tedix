/**
 * Harness eval trial report schemas: cache boundaries, trial steps, trials,
 * summaries and the replayable `HarnessEvalRunReport`.
 * Import via `@tedix/api-contract/schemas/harness-eval-report`.
 */

import * as z from "zod";

const Sha256DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

/**
 * One explicit cache boundary observed during one model step. The evaluator,
 * rather than this contract, decides which stable prompt section owns `key`.
 * `opportunityTokens` is the token count that could have been served from that
 * exact boundary; new prompt growth is deliberately excluded. This avoids the
 * run-length-confounded inference that treats the previous step's whole prompt
 * as a cache opportunity.
 */
export const HarnessEvalCacheBoundarySchema = z
	.object({
		key: z.string().min(1).max(200),
		opportunityTokens: z.number().int().nonnegative(),
		cacheReadTokens: z.number().int().nonnegative(),
	})
	.superRefine((boundary, ctx) => {
		if (boundary.cacheReadTokens > boundary.opportunityTokens) {
			ctx.addIssue({
				code: "custom",
				message: "cacheReadTokens cannot exceed opportunityTokens",
				path: ["cacheReadTokens"],
			});
		}
	});
export type HarnessEvalCacheBoundary = z.infer<
	typeof HarnessEvalCacheBoundarySchema
>;

export const HarnessEvalTrialStepSchema = z
	.object({
		sequence: z.number().int().positive(),
		inputTokens: z.number().int().nonnegative(),
		outputTokens: z.number().int().nonnegative(),
		/** Provider-billed cost in integer micro-US-dollars. */
		costUsdMicros: z.number().int().nonnegative(),
		cacheBoundaries: z.array(HarnessEvalCacheBoundarySchema).default([]),
	})
	.superRefine((step, ctx) => {
		const keys = new Set<string>();
		for (const [index, boundary] of step.cacheBoundaries.entries()) {
			if (keys.has(boundary.key)) {
				ctx.addIssue({
					code: "custom",
					message: `duplicate cache boundary key "${boundary.key}" in one step`,
					path: ["cacheBoundaries", index, "key"],
				});
			}
			keys.add(boundary.key);
		}
	});
export type HarnessEvalTrialStep = z.infer<typeof HarnessEvalTrialStepSchema>;

export const HarnessEvalTrialSchema = z
	.object({
		id: z.string().min(1).max(300),
		ordinal: z.number().int().positive(),
		/** Stable seed supplied to the model/simulator for exact replay. */
		seed: z.string().min(1).max(200),
		/** Digest of the complete task input presented to every trial. */
		inputDigest: Sha256DigestSchema,
		/** Digest of model/provider/sampling/tool settings held fixed across trials. */
		settingsDigest: Sha256DigestSchema,
		sourceTraceBundleId: z.string().min(1).max(300).optional(),
		status: z.enum(["completed", "error", "cancelled", "timed_out"]),
		score: z.number().nullable(),
		passed: z.boolean().nullable(),
		steps: z.array(HarnessEvalTrialStepSchema),
	})
	.superRefine((trial, ctx) => {
		if (trial.status === "completed") {
			if (trial.score === null) {
				ctx.addIssue({
					code: "custom",
					message: "completed trials require a score",
					path: ["score"],
				});
			}
			if (trial.passed === null) {
				ctx.addIssue({
					code: "custom",
					message: "completed trials require a pass verdict",
					path: ["passed"],
				});
			}
		} else if (trial.score !== null || trial.passed !== null) {
			ctx.addIssue({
				code: "custom",
				message: "non-completed trials cannot claim a score or pass verdict",
			});
		}
		const sequences = new Set<number>();
		for (const [index, step] of trial.steps.entries()) {
			if (sequences.has(step.sequence)) {
				ctx.addIssue({
					code: "custom",
					message: `duplicate step sequence ${step.sequence}`,
					path: ["steps", index, "sequence"],
				});
			}
			sequences.add(step.sequence);
		}
	});
export type HarnessEvalTrial = z.infer<typeof HarnessEvalTrialSchema>;

export const HarnessEvalBoundarySummarySchema = z.object({
	key: z.string(),
	opportunities: z.number().int().nonnegative(),
	opportunityTokens: z.number().int().nonnegative(),
	cacheReadTokens: z.number().int().nonnegative(),
	cacheBreakTokens: z.number().int().nonnegative(),
	hitRate: z.number().min(0).max(1).nullable(),
	breakRate: z.number().min(0).max(1).nullable(),
});
export type HarnessEvalBoundarySummary = z.infer<
	typeof HarnessEvalBoundarySummarySchema
>;

export const HarnessEvalTrialSummarySchema = z.object({
	trialCount: z.number().int().nonnegative(),
	completedTrials: z.number().int().nonnegative(),
	totalInputTokens: z.number().int().nonnegative(),
	totalOutputTokens: z.number().int().nonnegative(),
	totalCostUsdMicros: z.number().int().nonnegative(),
	meanCostUsdMicros: z.number().nonnegative(),
	cacheOpportunityTokens: z.number().int().nonnegative(),
	cacheReadTokens: z.number().int().nonnegative(),
	cacheBreakTokens: z.number().int().nonnegative(),
	cacheHitRate: z.number().min(0).max(1).nullable(),
	cacheBreakRate: z.number().min(0).max(1).nullable(),
	boundaries: z.array(HarnessEvalBoundarySummarySchema),
});
export type HarnessEvalTrialSummary = z.infer<
	typeof HarnessEvalTrialSummarySchema
>;

const HarnessEvalRunReportShapeSchema = z.object({
	protocolVersion: z.literal(1),
	/** Stable identity for retries of this complete trial cohort. */
	replayGroupKey: z.string().min(1).max(300),
	trials: z.array(HarnessEvalTrialSchema).min(2).max(100),
	summary: HarnessEvalTrialSummarySchema,
});

/**
 * Reproducible multi-trial evidence attached to one eval run. All trials replay
 * the same input and settings digests; only the stable seed/ordinal may vary.
 * Summary values are verified against leaf step telemetry at the API boundary.
 */
export const HarnessEvalRunReportSchema =
	HarnessEvalRunReportShapeSchema.superRefine((report, ctx) => {
		const ids = new Set<string>();
		const ordinals = new Set<number>();
		const inputDigest = report.trials[0]?.inputDigest;
		const settingsDigest = report.trials[0]?.settingsDigest;
		for (const [index, trial] of report.trials.entries()) {
			if (ids.has(trial.id)) {
				ctx.addIssue({
					code: "custom",
					message: `duplicate trial id "${trial.id}"`,
					path: ["trials", index, "id"],
				});
			}
			if (ordinals.has(trial.ordinal)) {
				ctx.addIssue({
					code: "custom",
					message: `duplicate trial ordinal ${trial.ordinal}`,
					path: ["trials", index, "ordinal"],
				});
			}
			if (trial.inputDigest !== inputDigest) {
				ctx.addIssue({
					code: "custom",
					message: "every trial must replay the same input digest",
					path: ["trials", index, "inputDigest"],
				});
			}
			if (trial.settingsDigest !== settingsDigest) {
				ctx.addIssue({
					code: "custom",
					message: "every trial must replay the same settings digest",
					path: ["trials", index, "settingsDigest"],
				});
			}
			ids.add(trial.id);
			ordinals.add(trial.ordinal);
		}
		for (let ordinal = 1; ordinal <= report.trials.length; ordinal += 1) {
			if (!ordinals.has(ordinal)) {
				ctx.addIssue({
					code: "custom",
					message: "trial ordinals must be contiguous from 1",
					path: ["trials"],
				});
				break;
			}
		}
		const expected = summarizeHarnessEvalTrials(report.trials);
		if (JSON.stringify(report.summary) !== JSON.stringify(expected)) {
			ctx.addIssue({
				code: "custom",
				message: "summary must equal the canonical trial telemetry fold",
				path: ["summary"],
			});
		}
	});
export type HarnessEvalRunReport = z.infer<typeof HarnessEvalRunReportSchema>;

/** Fold explicit per-boundary opportunities; never infer them from run length. */
export function summarizeHarnessEvalTrials(
	trials: readonly HarnessEvalTrial[],
): HarnessEvalTrialSummary {
	let completedTrials = 0;
	let totalInputTokens = 0;
	let totalOutputTokens = 0;
	let totalCostUsdMicros = 0;
	const byBoundary = new Map<
		string,
		{
			opportunities: number;
			opportunityTokens: number;
			cacheReadTokens: number;
		}
	>();
	for (const trial of trials) {
		if (trial.status === "completed") completedTrials += 1;
		for (const step of trial.steps) {
			totalInputTokens += step.inputTokens;
			totalOutputTokens += step.outputTokens;
			totalCostUsdMicros += step.costUsdMicros;
			for (const boundary of step.cacheBoundaries) {
				const aggregate = byBoundary.get(boundary.key) ?? {
					opportunities: 0,
					opportunityTokens: 0,
					cacheReadTokens: 0,
				};
				aggregate.opportunities += 1;
				aggregate.opportunityTokens += boundary.opportunityTokens;
				aggregate.cacheReadTokens += boundary.cacheReadTokens;
				byBoundary.set(boundary.key, aggregate);
			}
		}
	}
	const boundaries = [...byBoundary.entries()]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([key, value]): HarnessEvalBoundarySummary => {
			const cacheBreakTokens = value.opportunityTokens - value.cacheReadTokens;
			return {
				key,
				...value,
				cacheBreakTokens,
				hitRate:
					value.opportunityTokens === 0
						? null
						: value.cacheReadTokens / value.opportunityTokens,
				breakRate:
					value.opportunityTokens === 0
						? null
						: cacheBreakTokens / value.opportunityTokens,
			};
		});
	const cacheOpportunityTokens = boundaries.reduce(
		(total, boundary) => total + boundary.opportunityTokens,
		0,
	);
	const cacheReadTokens = boundaries.reduce(
		(total, boundary) => total + boundary.cacheReadTokens,
		0,
	);
	const cacheBreakTokens = cacheOpportunityTokens - cacheReadTokens;
	return {
		trialCount: trials.length,
		completedTrials,
		totalInputTokens,
		totalOutputTokens,
		totalCostUsdMicros,
		meanCostUsdMicros:
			trials.length === 0 ? 0 : totalCostUsdMicros / trials.length,
		cacheOpportunityTokens,
		cacheReadTokens,
		cacheBreakTokens,
		cacheHitRate:
			cacheOpportunityTokens === 0
				? null
				: cacheReadTokens / cacheOpportunityTokens,
		cacheBreakRate:
			cacheOpportunityTokens === 0
				? null
				: cacheBreakTokens / cacheOpportunityTokens,
		boundaries,
	};
}
