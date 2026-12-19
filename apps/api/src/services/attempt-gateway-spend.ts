import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import type { CodingRelayVendor } from "@tedix/api-contract/utils/runner-providers";
import type { DbClient } from "@tedix/db/client";
import {
	providerKeySpendAttribution,
	providerKeySpendMonthStart,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";
import { formatSpendUsd as usd } from "./format-spend-usd";

export type RelaySpendRoute = {
	providerId: string;
	provider: RunnerProviders[string];
	vendor: "gateway" | "aws-bedrock" | CodingRelayVendor;
};

/**
 * How the relayed calls are counted: the provider and resource chat records
 * for the same key, so one monthly spend limit covers chat and coding. The
 * organization's providers decide whether a Bedrock key also counts the
 * CloudWatch meter of its account and region.
 */
export function relaySpendIdentity(
	route: RelaySpendRoute,
	providers: RunnerProviders = {},
) {
	if (route.vendor === "gateway")
		return {
			provider: "tenant" as const,
			providerResource: null,
			gatewayProviderId: route.providerId,
		};
	return providerKeySpendAttribution(
		providers,
		route.providerId,
		route.provider.apiKey!,
	);
}

/**
 * Why the provider's monthly spend limit refuses another call, or null. The
 * sum holds every recorded call of the key: chat, earlier relayed calls of
 * this and concurrent Attempts, direct Bedrock Attempts and the CloudWatch
 * meter. Checked before each relayed call, so a limit is overshot by at most
 * the calls already in flight when it is reached.
 */
export async function relaySpendLimitProblem(
	db: DbClient,
	orgId: string,
	route: RelaySpendRoute,
	now = new Date(),
	providers: RunnerProviders = {},
) {
	const limit = route.provider.monthlySpendLimitUsd;
	if (limit === undefined) return null;
	const since = providerKeySpendMonthStart(now);
	const spent = await sumProviderKeySpend(db, {
		organizationId: orgId,
		...relaySpendIdentity(route, providers),
		since,
	});
	return spent.costUsd >= limit
		? `${route.provider.name} reached its monthly spend limit of ${usd(limit)}: ${usd(spent.costUsd)} spent since ${since.slice(0, 10)}. An organization owner can raise or remove the limit on Settings > Providers.`
		: null;
}
