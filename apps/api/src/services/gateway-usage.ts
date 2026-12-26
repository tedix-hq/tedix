import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import {
	bedrockDeploymentScope,
	bedrockExecutionRegion,
} from "@tedix/api-contract/schemas/bedrock-normalization";
import {
	gatewayProviderOfRef,
	VENDOR_KEY_ORIGINS,
} from "@tedix/api-contract/schemas/provider-execution";
import type { RecordGatewayUsageInput } from "@tedix/api-contract/schemas/runtime-entitlements";
import type { RunnerProviderModel } from "@tedix/api-contract/schemas/runner-policy";
import type { FleetAuthorityEnv } from "../lib/fleet-authority";
import { coreDb, coreQueryDb } from "@tedix/db/core-store/scope";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { getProviderExecutionsByIds } from "@tedix/db/queries/provider-executions";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import type { DbQueryClient } from "@tedix/db/query-client";
import {
	computeCost,
	type ProviderTokenUsage,
} from "@tedix/db/utils/model-pricing";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import { estimateModelsDevCost } from "./models-dev-catalog";
import { priceProviderUsage } from "./provider-model-pricing";
import { buildTenantPaidCallRow } from "./tenant-paid-usage";

/**
 * Where models.dev prices a call to an organization's gateway: a Cloudflare
 * AI Gateway's `anthropic/…`, `openai/…` and `google-ai-studio/…` models at
 * those vendors' prices, any other model by the gateway's own origin
 * (OpenRouter by its own ids).
 */
function gatewayCallPricing(providerOrigin: string, model: string) {
	const vendor = /^(anthropic|openai|google-ai-studio)\/(.+)$/.exec(model);
	return vendor &&
		new URL(providerOrigin).hostname === "gateway.ai.cloudflare.com"
		? {
				providerOrigin:
					VENDOR_KEY_ORIGINS[vendor[1] as keyof typeof VENDOR_KEY_ORIGINS],
				modelId: vendor[2]!,
			}
		: { providerOrigin, modelId: model };
}

/** Estimate at the catalog price, or use the prices saved for this gateway model. */
export async function estimateGatewayCost(
	db: DbQueryClient,
	providerOrigin: string,
	modelId: string,
	usage: ProviderTokenUsage,
	loadModel: () =>
		| RunnerProviderModel
		| undefined
		| Promise<RunnerProviderModel | undefined>,
) {
	const catalog = await estimateModelsDevCost(
		db,
		gatewayCallPricing(providerOrigin, modelId),
		usage,
	).catch(() => null);
	if (catalog) return { ...catalog, costReason: "models_dev_estimate" };

	const price = (await loadModel())?.cost;
	if (price?.input === undefined || price.output === undefined) return null;
	const toMicrousd = (dollars: number) => Math.round(dollars * 1_000_000);
	const costUsd = computeCost(
		{
			inputMicrousdPerMillion: toMicrousd(price.input),
			outputMicrousdPerMillion: toMicrousd(price.output),
			cacheReadMicrousdPerMillion: toMicrousd(price.cache_read ?? price.input),
			cacheWriteMicrousdPerMillion: toMicrousd(
				price.cache_write ?? price.input,
			),
		},
		usage,
	);
	return costUsd === null
		? null
		: {
				costUsd,
				rateVersionId: null,
				costReason: "provider_model_estimate",
			};
}

type UsageEnv = FleetAuthorityEnv & {
	D1_REQUESTS?: AnalyticsEngineDataset;
	AWS_BEDROCK_ACCOUNT_ID?: string;
};

async function estimateBedrockCost(
	env: UsageEnv,
	execution: NonNullable<
		Awaited<ReturnType<typeof getProviderExecutionsByIds>>[number]
	>,
	input: RecordGatewayUsageInput & { usage: ProviderTokenUsage },
) {
	const identity = {
		provider: execution.provider,
		modelId: execution.requestModel,
		deploymentScope: execution.deploymentScope,
		occurredAt: input.occurredAt,
	};
	const price = await priceProviderUsage(env, identity, input.usage);
	const referenceAccount = env.AWS_BEDROCK_ACCOUNT_ID?.trim();
	const governed =
		price.reason === "missing_rate" &&
		referenceAccount &&
		referenceAccount !== execution.providerResource
			? await priceProviderUsage(
					env,
					{
						...identity,
						deploymentScope: bedrockDeploymentScope(
							referenceAccount,
							bedrockExecutionRegion(execution),
							identity.modelId,
						),
					},
					input.usage,
				)
			: price;
	if (governed.costUsd !== null)
		return {
			costUsd: governed.costUsd,
			rateVersionId: governed.rateVersionId,
			costReason: "tenant_paid",
		};
	const estimate = await estimateModelsDevCost(
		coreQueryDb(env),
		{
			providerOrigin: execution.providerOrigin!,
			modelId: execution.requestModel,
		},
		input.usage,
	);
	return estimate && { ...estimate, costReason: "models_dev_estimate" };
}

/** Record usage for an admitted tenant call that bypassed Tedix's AI Gateway. */
export async function recordGatewayUsage(
	env: UsageEnv,
	input: RecordGatewayUsageInput,
	options?: { cmsModality: "text" | "image" },
): Promise<{ recorded: boolean }> {
	const db = coreQueryDb(env);
	const [execution] = await getProviderExecutionsByIds(db, [input.executionId]);
	if (
		!execution ||
		execution.organizationId !== input.organizationId ||
		execution.settlementMode !== "external" ||
		!execution.providerOrigin ||
		!execution.deployment
	)
		return { recorded: false };
	const providerId =
		execution.provider === "tenant"
			? gatewayProviderOfRef(execution.requestModel)
			: null;
	const directVendorKey =
		(execution.provider === "anthropic" ||
			execution.provider === "openai" ||
			execution.provider === "google-ai-studio") &&
		execution.transportKind === "direct-https" &&
		Boolean(execution.providerKeyId);
	const directBedrock =
		execution.provider === "aws-bedrock" &&
		execution.transportKind === "direct-https" &&
		Boolean(execution.providerKeyId);

	if (!providerId && !directVendorKey && (!directBedrock || options))
		return { recorded: false };

	const modelId = execution.deployment;
	let estimate = null;
	if (input.usage) {
		estimate = directBedrock
			? await estimateBedrockCost(env, execution, {
					...input,
					usage: input.usage,
				}).catch(() => null)
			: await estimateGatewayCost(
					db,
					execution.providerOrigin,
					modelId,
					input.usage,
					async () => {
						if (!providerId) return undefined;
						const providers = await getOrganizationProviders(
							db,
							execution.organizationId,
						);
						return providers[providerId]?.models[modelId];
					},
				).catch(() => null);
	}
	const row = buildTenantPaidCallRow({
		organizationId: execution.organizationId,
		tediId: execution.tediId,
		runId: execution.runId,
		workItemId: execution.workItemId,
		executionId: execution.id,
		embeddedAttribution: execution.embeddedAttribution,
		requestModel: execution.requestModel,
		upstreamModelId: execution.deployment,
		providerOrigin: execution.providerOrigin,
		usage: input.usage,
		estimate,
		success: input.success,
		occurredAt: input.occurredAt,
		callDurationMs: input.callDurationMs,
	});
	if (directVendorKey) row.provider = execution.provider;
	if (directBedrock) {
		row.provider = "aws-bedrock";
		row.gatewayId = "direct:aws-bedrock";
	}
	if ((!input.usage && providerId) || (directBedrock && !estimate)) {
		row.estimatedCostUsd = null;
		row.costBasis = "unknown";
		row.costReason = input.usage ? "missing_rate" : "missing_usage";
	}
	if (options) {
		row.usageKind =
			options.cmsModality === "image" ? "image_generation" : "text_generation";
		if (options.cmsModality === "image") {
			row.usageUnit = "images";
			row.usageQuantity = 1;
		}
	}
	const rows = await insertCallCosts(coreDb(env), [row]);
	if (options || directVendorKey)
		emitCallCostDataPoints(env.D1_REQUESTS, rows.map(callCostAnalyticsEvent));
	return { recorded: rows.length > 0 };
}
