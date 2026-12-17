import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import {
	gatewayProviderOfRef,
	VENDOR_KEY_ORIGINS,
} from "@tedix/api-contract/schemas/provider-execution";
import type { RecordGatewayUsageInput } from "@tedix/api-contract/schemas/runtime-entitlements";
import type { RunnerProviderModel } from "@tedix/api-contract/schemas/runner-policy";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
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

/**
 * Record one direct call on an organization's own gateway or native vendor key.
 * Only an admitted execution of that organization
 * records, and only once. The estimate uses models.dev prices when available
 * and the gateway model's saved prices otherwise.
 */
export async function recordGatewayUsage(
	env: CoreStoreEnv & { D1_REQUESTS?: AnalyticsEngineDataset },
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
	if (!providerId && !directVendorKey) return { recorded: false };

	const modelId = execution.deployment;
	const estimate = input.usage
		? await estimateGatewayCost(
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
			).catch(() => null)
		: null;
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
