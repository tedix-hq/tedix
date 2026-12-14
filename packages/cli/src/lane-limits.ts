import type { LaneLimits } from "@tedix/api-contract/schemas/runner-routing";
import type { TaskContractTerms } from "@tedix/api-contract/schemas/task-contract-terms";
import { hasAdoptedEmptyTaskBudget } from "@tedix/api-contract/utils/task-contract-terms";

export function withTaskBudget(
	limits: LaneLimits,
	budget: TaskContractTerms["budget"] | undefined,
	workMetadata?: Record<string, unknown> | null,
): LaneLimits {
	if (!budget || hasAdoptedEmptyTaskBudget(budget, workMetadata)) return limits;
	const routeTokenCap = limits.maxTokens || undefined;
	const taskTokenCap = budget.maxTokens || undefined;
	return {
		...limits,
		maxTokens:
			routeTokenCap && taskTokenCap
				? Math.min(routeTokenCap, taskTokenCap)
				: (routeTokenCap ?? taskTokenCap),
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
	transcriptBaseline?: { turns: number; tokens: number };
	reason?: string;
}

export function laneLimitReason(
	limits: LaneLimits,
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
		limits.maxCostUsd === 0 ||
		(limits.maxCostUsd !== undefined &&
			limits.usdPerMillionTokens !== undefined &&
			(state.tokens * limits.usdPerMillionTokens) / 1_000_000 >=
				limits.maxCostUsd)
	)
		return `Attempt estimated cost limit reached ($${limits.maxCostUsd})`;
}

export function hasUsageLimits(limits: LaneLimits) {
	return (
		limits.maxTurns !== undefined ||
		!!limits.maxTokens ||
		limits.maxCostUsd !== undefined
	);
}
