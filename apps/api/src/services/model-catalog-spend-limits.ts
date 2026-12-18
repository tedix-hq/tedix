import type { ModelCatalogEntry } from "@tedix/api-contract/schemas/model-catalog";
import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import { gatewayForModelRef } from "@tedix/api-contract/utils/runner-providers";
import { providerKeyCandidates } from "@tedix/api-contract/utils/runner-provider-resolution";
import type { DbClient } from "@tedix/db/client";
import {
	providerKeySpendAttribution,
	providerKeySpendMonthStart,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";

const usd = (value: number) =>
	`$${value < 1 ? value.toFixed(4).replace(/0{1,2}$/, "") : value.toFixed(2)}`;

type SpendQuery = ReturnType<typeof providerKeySpendAttribution>;

/**
 * Refs whose own key or gateway reached its monthly spend limit: the same
 * rule and spend read as admission, so the picker names what a send would
 * refuse. Admission falls through to the next key of a vendor after a spend
 * refusal, so a model is blocked only when every key that could run it is at
 * or over its limit. Providers without a limit are not read.
 */
export async function providersOverSpendLimit(input: {
	db: DbClient;
	organizationId: string;
	providers: RunnerProviders;
	entries: readonly ModelCatalogEntry[];
	nowMs: number;
}): Promise<Map<string, { detail: string }>> {
	const since = providerKeySpendMonthStart(new Date(input.nowMs));
	const spendOf = new Map<string, Promise<number>>();
	const spent = (cacheKey: string, query: SpendQuery) => {
		let pending = spendOf.get(cacheKey);
		if (!pending) {
			pending = sumProviderKeySpend(input.db, {
				...query,
				organizationId: input.organizationId,
				since,
			}).then((total) => total.costUsd);
			spendOf.set(cacheKey, pending);
		}
		return pending;
	};
	const blocked = new Map<string, { detail: string }>();
	await Promise.all(
		input.entries.map(async (entry) => {
			type Owner = { id: string; name: string; limit?: number };
			let owners: Array<{ owner: Owner; query: SpendQuery }>;
			const gateway = gatewayForModelRef(input.providers, entry.ref);
			if (gateway) {
				owners = [
					{
						owner: {
							id: gateway.id,
							name: gateway.provider.name,
							limit: gateway.provider.monthlySpendLimitUsd,
						},
						query: {
							provider: "tenant",
							providerResource: null,
							gatewayProviderId: gateway.id,
						},
					},
				];
			} else if (
				entry.provider === "aws-bedrock" ||
				entry.provider === "azure-openai" ||
				entry.provider === "anthropic" ||
				entry.provider === "openai" ||
				entry.provider === "google" ||
				(entry.provider === "workers-ai" && entry.modelId.startsWith("@cf/"))
			) {
				owners = providerKeyCandidates(
					input.providers,
					entry.provider,
					entry.modelId,
				).flatMap((found) => {
					const key = found.provider.apiKey;
					return key
						? [
								{
									owner: {
										id: found.id,
										name: found.provider.name,
										limit: found.provider.monthlySpendLimitUsd,
									},
									query: providerKeySpendAttribution(
										input.providers,
										found.id,
										key,
									),
								},
							]
						: [];
				});
			} else return;
			if (!owners.length) return;
			const over: Array<{ owner: Owner & { limit: number }; costUsd: number }> =
				[];
			for (const { owner, query } of owners) {
				if (owner.limit === undefined) return;
				const costUsd = await spent(owner.id, query);
				if (costUsd < owner.limit) return;
				over.push({ owner: { ...owner, limit: owner.limit }, costUsd });
			}
			const { owner, costUsd } = over[0]!;
			blocked.set(entry.ref, {
				detail: `${owner.name} reached its monthly spend limit of ${usd(owner.limit)}: ${usd(costUsd)} spent since ${since.slice(0, 10)}. An organization owner can raise or remove the limit on Settings > Providers.`,
			});
		}),
	);
	return blocked;
}
