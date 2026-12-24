import { laneLimitsSchema } from "@tedix/api-contract/schemas/runner-routing";
import type { TaskContractTerms } from "@tedix/api-contract/schemas/task-contract-terms";
import { hasAdoptedEmptyTaskBudget } from "@tedix/api-contract/utils/task-contract-terms";
import * as z from "zod";

/** Route limits plus the token cap of the Work's own task contract. */
export const runLimitsSchema = laneLimitsSchema.safeExtend({
	/** Counted by taskBudgetTokens, unlike the route's maxTokens. */
	maxTaskTokens: z.number().int().positive().optional(),
});
export type RunLimits = z.infer<typeof runLimitsSchema>;

/**
 * Tokens that count against a task contract: new input, cache writes and
 * output. Every model call reads the whole conversation again from the cache,
 * so cache reads grow with the number of calls, not with the work done; they
 * are still paid for under the contract's maxCostUsd.
 */
export function taskBudgetTokens(usage: {
	input: number;
	cached: number;
	output: number;
}): number {
	return Math.max(0, usage.input - usage.cached) + usage.output;
}

export function withTaskBudget(
	limits: RunLimits,
	budget: TaskContractTerms["budget"] | undefined,
	workMetadata?: Record<string, unknown> | null,
): RunLimits {
	if (!budget || hasAdoptedEmptyTaskBudget(budget, workMetadata)) return limits;
	return {
		...limits,
		maxTokens: limits.maxTokens || undefined,
		maxTaskTokens: budget.maxTokens || undefined,
		maxCostUsd:
			limits.usdPerMillionTokens || budget.maxCostUsd === 0
				? Math.min(limits.maxCostUsd ?? Infinity, budget.maxCostUsd)
				: undefined,
	};
}

export interface LaneLimitState {
	startedAt: number;
	turns: number;
	tokens: number;
	/** The part of `tokens` read from the provider's cache. */
	cachedTokens?: number;
	transcriptBaseline?: { turns: number; tokens: number; cachedTokens?: number };
	reason?: string;
}

export function laneLimitReason(
	limits: RunLimits,
	state: LaneLimitState,
	now = Date.now(),
) {
	if (state.reason) return state.reason;
	if (limits.timeoutSec && now - state.startedAt >= limits.timeoutSec * 1000)
		return `Attempt wall time limit reached (${limits.timeoutSec} seconds)`;
	if (limits.maxTurns && state.turns >= limits.maxTurns)
		return `Attempt turn limit reached (${limits.maxTurns} model responses)`;
	if (limits.maxTokens && state.tokens >= limits.maxTokens)
		return `Attempt token limit reached (${limits.maxTokens} tokens)`;
	if (
		limits.maxTaskTokens &&
		state.tokens - (state.cachedTokens ?? 0) >= limits.maxTaskTokens
	)
		return `Task contract token limit reached (${limits.maxTaskTokens} tokens, not counting cache reads)`;
	if (
		limits.maxCostUsd === 0 ||
		(limits.maxCostUsd !== undefined &&
			limits.usdPerMillionTokens !== undefined &&
			(state.tokens * limits.usdPerMillionTokens) / 1_000_000 >=
				limits.maxCostUsd)
	)
		return `Attempt estimated cost limit reached ($${limits.maxCostUsd})`;
}

export function hasUsageLimits(limits: RunLimits) {
	return (
		limits.maxTurns !== undefined ||
		!!limits.maxTokens ||
		!!limits.maxTaskTokens ||
		limits.maxCostUsd !== undefined
	);
}
