import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import type { DbClient } from "@tedix/db/client";
import {
	providerKeySpendAttribution,
	providerKeySpendMonthStart,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";
import { formatSpendUsd as usd } from "./format-spend-usd";
import {
	denyProviderKey,
	type KeyRefusal,
} from "./provider-key-admission-result";

type SpendContext = { db: DbClient; organizationId: string; now: number };

/** Why an own key may not pay another call this month, or null. */
export async function keySpendLimitRefusal(
	input: SpendContext,
	providers: RunnerProviders,
	found: { id: string; provider: RunnerProvider },
): Promise<KeyRefusal | null> {
	const { provider } = found;
	const limit = provider.monthlySpendLimitUsd;
	if (limit === undefined) return null;
	return monthlySpendRefusal(
		input,
		provider.name,
		limit,
		providerKeySpendAttribution(providers, found.id, provider.apiKey!),
	);
}

export async function gatewaySpendLimitRefusal(
	input: SpendContext,
	found: { id: string; provider: RunnerProvider },
): Promise<KeyRefusal | null> {
	const limit = found.provider.monthlySpendLimitUsd;
	if (limit === undefined) return null;
	return monthlySpendRefusal(input, found.provider.name, limit, {
		provider: "tenant",
		providerResource: null,
		gatewayProviderId: found.id,
	});
}

async function monthlySpendRefusal(
	input: SpendContext,
	name: string,
	limit: number,
	attribution: Omit<
		Parameters<typeof sumProviderKeySpend>[1],
		"organizationId" | "since"
	>,
): Promise<KeyRefusal | null> {
	const since = providerKeySpendMonthStart(new Date(input.now));
	const spent = await sumProviderKeySpend(input.db, {
		organizationId: input.organizationId,
		...attribution,
		since,
	});
	return spent.costUsd >= limit
		? denyProviderKey(
				"provider_spend_limit_reached",
				`${name} reached its monthly spend limit of ${usd(limit)}: ${usd(spent.costUsd)} spent since ${since.slice(0, 10)}. An organization owner can raise or remove the limit on Settings > Providers.`,
			)
		: null;
}
