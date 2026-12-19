/**
 * Credits to hold for one AI call, priced from the governed provider rate:
 * credits = ceil(cost in EUR x 2 / EUR 0.01) at the plan's pinned FX rate.
 */

import {
	autoRoutedPricingIdentity,
	readProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { aiCreditsForProviderCost } from "@tedix/api-contract/utils/credit-pricing";
import type { DbClient } from "../../client";
import type { NewProviderExecutionAttemptRow } from "../../schema/provider-executions";
import { computeCostMicros } from "../../utils/model-pricing";
import { parseCreditFx } from "./credit-pool";
import { createProviderModelRateLookup } from "./provider-model-rates";

/**
 * Estimated provider cost of one call in USD micros from the one governed
 * rate that applies. Input tokens are priced at the dearer of uncached input
 * and cache write until the provider reports the real split.
 */
export async function estimateProviderCostMicros(
	db: DbClient,
	input: {
		provider: string;
		modelId: string;
		deploymentScope: string;
		estimatedInputTokens: number;
		estimatedOutputTokens: number;
		now: string;
	},
): Promise<number> {
	const rates = await createProviderModelRateLookup(db)({
		provider: input.provider,
		modelId: input.modelId,
		deploymentScope: input.deploymentScope,
		occurredAt: input.now,
		inputTokens: input.estimatedInputTokens,
	});
	if (rates.length !== 1)
		throw new Error("Provider pricing is unavailable or ambiguous");
	const rate = rates[0]!;
	const cost = computeCostMicros(rate, {
		inputTokens: input.estimatedInputTokens,
		outputTokens: input.estimatedOutputTokens,
		cacheReadTokens: 0,
		cacheWriteTokens:
			rate.cacheWriteMicrousdPerMillion > rate.inputMicrousdPerMillion
				? input.estimatedInputTokens
				: 0,
	});
	if (cost === null) throw new Error("Provider cost estimate is invalid");
	return Number(cost);
}

/**
 * Credits held for a Workers AI call that no governed rate prices yet. Workers
 * AI settles on the cost AI Gateway reports, so the hold only has to admit the
 * call; settlement replaces it with the actual credits. EUR 0.05 is well above
 * the per-call cost of every unpriced Workers AI model seen in production.
 */
export const UNPRICED_WORKERS_AI_HOLD_CREDITS = 5;

const WORKERS_AI = "workers-ai";
const AUTO_ROUTER_MODEL = "cloudflare/auto";

/**
 * Credits for one priced call, or null when no single governed rate applies
 * at `now` (none published yet, or ambiguous).
 */
async function governedAiCostMicros(
	db: DbClient,
	input: {
		provider: string;
		modelId: string;
		deploymentScope: string | null | undefined;
		estimatedInputTokens: number;
		estimatedOutputTokens: number;
		now: string;
	},
): Promise<number | null> {
	if (!input.deploymentScope) return null;
	try {
		return await estimateProviderCostMicros(db, {
			provider: input.provider,
			modelId: input.modelId,
			deploymentScope: input.deploymentScope,
			estimatedInputTokens: input.estimatedInputTokens,
			estimatedOutputTokens: input.estimatedOutputTokens,
			now: input.now,
		});
	} catch {
		return null;
	}
}

/**
 * Credits to hold for one AI call, or null when it cannot be priced.
 *
 * A governed provider rate prices the call when one applies. Workers AI also
 * has cost evidence without a rate (AI Gateway reports the cost it settles
 * on), so an unpriced Workers AI model holds UNPRICED_WORKERS_AI_HOLD_CREDITS
 * instead of being refused. The Auto Router is admitted before it picks a
 * model: the hold covers the most expensive model its routing allows. Only a
 * call with no cost evidence at all (another provider with no rate, or no
 * pinned FX rate) returns null.
 */
export async function estimateAiCredits(
	db: DbClient,
	input: AiCreditEstimateInput & { creditFx: unknown },
): Promise<number | null> {
	return (await prepareAiCreditEstimate(db, input))(input.creditFx);
}

export interface AiCreditEstimateInput {
	provider: string;
	model: string;
	execution?: NewProviderExecutionAttemptRow;
	deploymentScope?: string;
	estimatedInputTokens: number;
	estimatedOutputTokens: number;
	now: string;
}

/**
 * Read the call's governed rates before the plan's FX rate is known, so an
 * admission can price it alongside its other reads. The returned function
 * applies the FX rate: credits to hold, or null when the call cannot be priced.
 */
export async function prepareAiCreditEstimate(
	db: DbClient,
	input: AiCreditEstimateInput,
): Promise<(creditFx: unknown) => number | null> {
	type Hold = { costMicros: number } | { credits: number } | null;
	const priced = (
		modelId: string,
		deploymentScope: string | null | undefined,
	) =>
		governedAiCostMicros(db, {
			provider: input.model === AUTO_ROUTER_MODEL ? WORKERS_AI : input.provider,
			modelId,
			deploymentScope,
			estimatedInputTokens: input.estimatedInputTokens,
			estimatedOutputTokens: input.estimatedOutputTokens,
			now: input.now,
		});
	let holds: Hold[];
	if (input.model === AUTO_ROUTER_MODEL) {
		let identity: ReturnType<typeof readProviderExecutionIdentity> | null =
			null;
		try {
			identity = input.execution
				? readProviderExecutionIdentity(input.execution)
				: null;
		} catch {
			identity = null;
		}
		const allowed = identity?.autoRouting?.allowedModels ?? null;
		holds =
			!identity || !allowed?.length
				? [{ credits: UNPRICED_WORKERS_AI_HOLD_CREDITS }]
				: await Promise.all(
						allowed.map(async (modelId): Promise<Hold> => {
							const routed = autoRoutedPricingIdentity(identity, modelId);
							const cost = routed
								? await priced(routed.modelId, routed.deploymentScope)
								: null;
							return cost === null
								? { credits: UNPRICED_WORKERS_AI_HOLD_CREDITS }
								: { costMicros: cost };
						}),
					);
	} else {
		const cost = await priced(
			input.model,
			input.execution?.deploymentScope ?? input.deploymentScope,
		);
		holds = [
			cost !== null
				? { costMicros: cost }
				: input.provider === WORKERS_AI
					? { credits: UNPRICED_WORKERS_AI_HOLD_CREDITS }
					: null,
		];
	}
	return (creditFx) => {
		const fx = parseCreditFx(creditFx);
		if (!fx) return null;
		let most: number | null = null;
		for (const hold of holds) {
			if (!hold) return null;
			const credits =
				"credits" in hold
					? hold.credits
					: aiCreditsForProviderCost(hold.costMicros, fx.microUsdPerEur);
			most = most === null ? credits : Math.max(most, credits);
		}
		return most;
	};
}

