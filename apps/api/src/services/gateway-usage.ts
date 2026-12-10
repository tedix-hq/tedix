import { gatewayProviderOfRef } from "@tedix/api-contract/schemas/provider-execution";
import type { RecordGatewayUsageInput } from "@tedix/api-contract/schemas/runtime-entitlements";
import { VENDOR_KEY_ORIGINS } from "@tedix/api-contract/schemas/provider-execution";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreDb, coreQueryDb } from "@tedix/db/core-store/scope";
import { getProviderExecutionsByIds } from "@tedix/db/queries/provider-executions";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import { estimateModelsDevCost } from "./models-dev-catalog";
import { buildTenantPaidCallRow } from "./tenant-paid-usage";

/**
 * Where models.dev prices a call to an organization's gateway: a Cloudflare
 * AI Gateway's `anthropic/…` and `openai/…` models at those vendors' prices,
 * any other model by the gateway's own origin (OpenRouter by its own ids).
 */
export function gatewayCallPricing(providerOrigin: string, model: string) {
	const vendor = /^(anthropic|openai)\/(.+)$/.exec(model);
	return vendor &&
		new URL(providerOrigin).hostname === "gateway.ai.cloudflare.com"
		? {
				providerOrigin:
					VENDOR_KEY_ORIGINS[vendor[1] as keyof typeof VENDOR_KEY_ORIGINS],
				modelId: vendor[2]!,
			}
		: { providerOrigin, modelId: model };
}

/**
 * Record one call to an organization's own gateway (Settings > Providers >
 * Your gateway). Only an admitted gateway execution of that organization
 * records, and only once. The cost is the models.dev estimate of the model
 * where models.dev lists it: OpenRouter by its own ids, a Cloudflare AI
 * Gateway's `anthropic/…` and `openai/…` models at those vendors' prices.
 */
export async function recordGatewayUsage(
	env: CoreStoreEnv,
	input: RecordGatewayUsageInput,
): Promise<{ recorded: boolean }> {
	const [execution] = await getProviderExecutionsByIds(coreQueryDb(env), [
		input.executionId,
	]);
	if (
		!execution ||
		execution.organizationId !== input.organizationId ||
		execution.provider !== "tenant" ||
		execution.settlementMode !== "external" ||
		!gatewayProviderOfRef(execution.requestModel) ||
		!execution.providerOrigin ||
		!execution.deployment
	)
		return { recorded: false };
	const priced = gatewayCallPricing(
		execution.providerOrigin,
		execution.deployment,
	);
	const estimate = input.usage
		? await estimateModelsDevCost(coreQueryDb(env), priced, input.usage).catch(
				() => null,
			)
		: null;
	const rows = await insertCallCosts(coreDb(env), [
		buildTenantPaidCallRow({
			organizationId: execution.organizationId,
			tediId: execution.tediId,
			runId: execution.runId,
			workItemId: execution.workItemId,
			executionId: execution.id,
			requestModel: execution.requestModel,
			upstreamModelId: execution.deployment,
			providerOrigin: execution.providerOrigin,
			usage: input.usage,
			estimate,
			success: input.success,
			occurredAt: input.occurredAt,
			callDurationMs: input.callDurationMs,
		}),
	]);
	return { recorded: rows.length > 0 };
}
