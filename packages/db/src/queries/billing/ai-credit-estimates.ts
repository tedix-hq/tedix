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
import { createProviderModelRateLookup } from "./provider-usage-prices";

interface PricedCall {
	provider: string;
	modelId: string;
	deploymentScope: string;
	estimatedInputTokens: number;
	now: string;
}

/** USD micros of a call by its output tokens, for its own input or a shorter one. */
type CostByOutput = (outputTokens: number, inputTokens?: number) => number;

/**
 * Estimated provider cost of one call in USD micros from the one governed
 * rate that applies. Input tokens are priced at the dearer of uncached input
 * and cache write until the provider reports the real split.
 */
export async function estimateProviderCostMicros(
	db: DbClient,
	input: PricedCall & { estimatedOutputTokens: number },
): Promise<number> {
	return (await providerCostByOutput(db, input))(input.estimatedOutputTokens);
}

async function providerCostByOutput(
	db: DbClient,
	input: PricedCall,
): Promise<CostByOutput> {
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
	return (outputTokens, inputTokens = input.estimatedInputTokens) => {
		const cost = computeCostMicros(rate, {
			inputTokens,
			outputTokens,
			cacheReadTokens: 0,
			cacheWriteTokens:
				rate.cacheWriteMicrousdPerMillion > rate.inputMicrousdPerMillion
					? inputTokens
					: 0,
		});
		if (cost === null) throw new Error("Provider cost estimate is invalid");
		return Number(cost);
	};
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
 * The cost of one priced call, or null when no single governed rate applies
 * at `now` (none published yet, or ambiguous).
 */
async function governedAiCost(
	db: DbClient,
	input: Omit<PricedCall, "deploymentScope"> & {
		deploymentScope: string | null | undefined;
		estimatedOutputTokens: number;
	},
): Promise<CostByOutput | null> {
	if (!input.deploymentScope) return null;
	try {
		const cost = await providerCostByOutput(db, {
			...input,
			deploymentScope: input.deploymentScope,
		});
		// A call whose estimate cannot be priced has no usable rate.
		cost(input.estimatedOutputTokens);
		return cost;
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
	return (
		(await prepareAiCreditEstimate(db, input))(input.creditFx)?.credits ?? null
	);
}

/** What one call holds, and what it would hold with a lower output limit. */
export interface AiCreditQuote {
	/** Credits for the whole estimate. */
	credits: number;
	/** Credits with at most this many output tokens, for the same input or a shorter one. */
	creditsFor(outputTokens: number, inputTokens?: number): number;
}

/**
 * The most output tokens within `estimatedOutputTokens` that `credits` pay
 * for together with the input; null when they do not even cover the input.
 */
export function outputTokensWithin(
	quote: Pick<AiCreditQuote, "creditsFor">,
	credits: number,
	estimatedOutputTokens: number,
): number | null {
	let within = 0;
	let above = estimatedOutputTokens + 1;
	while (above - within > 1) {
		const middle = Math.floor((within + above) / 2);
		if (quote.creditsFor(middle) <= credits) within = middle;
		else above = middle;
	}
	return within > 0 ? within : null;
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
 * applies the FX rate: the call's quote, or null when it cannot be priced.
 */
export async function prepareAiCreditEstimate(
	db: DbClient,
	input: AiCreditEstimateInput,
): Promise<(creditFx: unknown) => AiCreditQuote | null> {
	type Hold = { cost: CostByOutput } | { credits: number } | null;
	const priced = (
		modelId: string,
		deploymentScope: string | null | undefined,
	) =>
		governedAiCost(db, {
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
								: { cost };
						}),
					);
	} else {
		const cost = await priced(
			input.model,
			input.execution?.deploymentScope ?? input.deploymentScope,
		);
		holds = [
			cost !== null
				? { cost }
				: input.provider === WORKERS_AI
					? { credits: UNPRICED_WORKERS_AI_HOLD_CREDITS }
					: null,
		];
	}
	return (creditFx) => {
		const fx = parseCreditFx(creditFx);
		if (!fx) return null;
		const priced = holds.filter((hold) => hold !== null);
		if (priced.length < holds.length) return null;
		const creditsFor = (outputTokens: number, inputTokens?: number) =>
			Math.max(
				...priced.map((hold) =>
					"credits" in hold
						? hold.credits
						: aiCreditsForProviderCost(
								hold.cost(outputTokens, inputTokens),
								fx.microUsdPerEur,
							),
				),
			);
		return { credits: creditsFor(input.estimatedOutputTokens), creditsFor };
	};
}
