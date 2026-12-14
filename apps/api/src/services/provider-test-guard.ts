import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import { VENDOR_KEY_ORIGINS } from "@tedix/api-contract/schemas/provider-execution";
import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import type { DbClient } from "@tedix/db/client";
import {
	PROVIDER_TEST_GATEWAY_ID,
	providerKeySpendAttribution,
	providerKeySpendMonthStart,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import type { NewTediCallCost } from "@tedix/db/schema/tedis";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import {
	bedrockMeterCredentials,
	loadBedrockUsageMeterPolicy,
	type BedrockMeterCredentialsEnv,
} from "../lib/bedrock-meter-config";
import {
	authorizeRouteResidency,
	DataResidencyError,
	type ResidencyDestination,
} from "./data-residency";
import { estimateGatewayCost } from "./gateway-usage";
import { estimateModelsDevCost } from "./models-dev-catalog";

export type ProviderTestUsage = { inputTokens: number; outputTokens: number };

/**
 * What an admin test call (the Test button or the daily connection check)
 * must pass before it is sent, and how its usage is recorded. The test runs
 * on the organization's own key or gateway, so the organization pays it.
 */
export interface ProviderTestGuard {
	/** Why the call may not be sent to this destination, or null. */
	admit(destination: ResidencyDestination): Promise<string | null>;
	/** Write the tenant-paid ledger row of the answered call. */
	record(
		destination: ResidencyDestination,
		usage: ProviderTestUsage,
	): Promise<void>;
}

const count = (value: unknown) =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: 0;
const usd = (value: number) => `$${value.toFixed(2)}`;

/** Token counts of an answered test call, in any of the vendors' shapes. */
export function testCallUsage(body: unknown): ProviderTestUsage | null {
	if (!body || typeof body !== "object") return null;
	const root = body as Record<string, Record<string, unknown> | undefined>;
	const usage = root.usage ?? (root.result?.usage as typeof root.usage);
	const google = root.usageMetadata;
	const inputTokens = count(
		usage?.input_tokens ??
			usage?.prompt_tokens ??
			usage?.inputTokens ??
			google?.promptTokenCount,
	);
	const outputTokens = count(
		usage?.output_tokens ??
			usage?.completion_tokens ??
			usage?.outputTokens ??
			google?.candidatesTokenCount,
	);
	return inputTokens + outputTokens > 0 ? { inputTokens, outputTokens } : null;
}

/**
 * The guard for one provider of an organization. `providerId` is the saved
 * provider the key or gateway belongs to, or null when it is not saved yet:
 * such a test has no spend limit, and its row counts toward no provider.
 */
export function providerTestGuard(input: {
	db: DbClient;
	env: BedrockMeterCredentialsEnv & {
		D1_REQUESTS?: Parameters<typeof emitCallCostDataPoints>[0];
	};
	organizationId: string;
	providers: RunnerProviders;
	providerId: string | null;
	now?: () => number;
}): ProviderTestGuard {
	const { db, organizationId, providers, providerId } = input;
	const now = input.now ?? Date.now;
	const provider = providerId ? providers[providerId] : undefined;
	const spendIdentity = () =>
		provider?.apiKey
			? providerKeySpendAttribution(providers, providerId!, provider.apiKey)
			: {
					provider: "tenant" as const,
					providerResource: null,
					gatewayProviderId: providerId!,
				};
	return {
		async admit(destination) {
			try {
				await authorizeRouteResidency({
					db,
					organizationId,
					execution: destination,
					now: now(),
					modalities: ["text"],
				});
			} catch (error) {
				if (error instanceof DataResidencyError)
					return error.message.slice(error.code.length + 2);
				throw error;
			}
			const limit = provider?.monthlySpendLimitUsd;
			if (limit === undefined) return null;
			const since = providerKeySpendMonthStart(new Date(now()));
			const spent = await sumProviderKeySpend(db, {
				organizationId,
				...spendIdentity(),
				since,
			});
			return spent.costUsd >= limit
				? `${provider!.name} reached its monthly spend limit of ${usd(limit)}, so no test call was sent. An organization owner can raise or remove the limit on Settings > Providers.`
				: null;
		},
		async record(destination, usage) {
			const origin = destination.providerOrigin;
			if (!origin) return;
			if (
				destination.provider === "aws-bedrock" &&
				bedrockMeterCredentials(input.env)
			) {
				// CloudWatch already meters this account and region.
				const region = /^https:\/\/bedrock-[a-z]+\.([a-z0-9-]+)\./.exec(
					origin,
				)?.[1];
				const policy = await loadBedrockUsageMeterPolicy(db);
				if (
					policy?.accounts.some(
						(account) =>
							account.accountId === destination.providerResource &&
							account.organizationId === organizationId &&
							!!region &&
							account.regions.includes(region),
					)
				)
					return;
			}
			const tokens = { ...usage, cacheReadTokens: 0, cacheWriteTokens: 0 };
			const model = destination.deployment ?? destination.requestModel;
			const estimate = await (
				destination.provider === "tenant"
					? estimateGatewayCost(
							db,
							origin,
							model,
							tokens,
							() => provider?.models[model],
						)
					: estimateModelsDevCost(
							db,
							{
								// Azure deployments use the names of the OpenAI models they serve.
								providerOrigin:
									destination.provider === "azure-openai"
										? VENDOR_KEY_ORIGINS.openai
										: origin,
								modelId: model,
							},
							tokens,
						).then(
							(found) =>
								found && { ...found, costReason: "models_dev_estimate" },
						)
			).catch(() => null);
			const row: NewTediCallCost = {
				id: crypto.randomUUID(),
				orgId: organizationId,
				tediId: null,
				gatewayLogId: `${PROVIDER_TEST_GATEWAY_ID}:${crypto.randomUUID()}`,
				gatewayId: PROVIDER_TEST_GATEWAY_ID,
				snapshotAt: new Date(now()).toISOString(),
				model: destination.requestModel,
				provider: destination.provider,
				providerResource: destination.providerResource,
				providerBaseUrl: origin,
				deployment: destination.deployment,
				runId: null,
				workItemId: null,
				sessionType: "kernel",
				source: `${providerId ?? "unsaved"}:test`,
				...tokens,
				totalTokens: tokens.inputTokens + tokens.outputTokens,
				estimatedCostUsd: estimate?.costUsd ?? null,
				// No execution: the organization's key paid, so no Tedix credits move.
				executionId: null,
				rateVersionId: estimate?.rateVersionId ?? null,
				costBasis: estimate ? "governed_estimate" : "unknown",
				costReason: estimate?.costReason ?? "missing_rate",
				sessionCount: 1,
				success: true,
				cached: false,
				dataQuality: estimate ? "ok" : "quarantined_no_pricing",
			};
			const inserted = await insertCallCosts(db, [row]);
			emitCallCostDataPoints(
				input.env.D1_REQUESTS,
				inserted.map(callCostAnalyticsEvent),
			);
		},
	};
}
