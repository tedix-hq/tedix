import {
	localModelConfig,
	type LocalModelEnv,
} from "@tedix/api-contract/schemas/local-model";
import type { ModelProviderId } from "@tedix/api-contract/schemas/model-catalog";
import type { ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import { ApiKeyVendorSchema } from "@tedix/api-contract/schemas/runner-providers";
import {
	modelsDevProviderFor,
	modelsDevModelIdForApiKey,
} from "@tedix/api-contract/utils/models-dev";
import { gatewayForModelRef } from "@tedix/api-contract/utils/runner-providers";
import { providerKeyFor } from "@tedix/api-contract/utils/runner-provider-resolution";
import {
	resolveBedrockGateway,
	type BedrockEnv,
} from "@tedix/workers-ai/gateway-transport";

export interface ModelCatalogEnv extends Omit<BedrockEnv, "AI">, LocalModelEnv {
	AI?: unknown;
	AZURE_OPENAI_RESOURCE?: string;
	AZURE_OPENAI_BASE_URL?: string;
	AZURE_CHAT_DEPLOYMENT?: string;
}

/** Enabled own-key vendors. Admission still resolves credentials and spend limits. */
export function organizationKeyVendors(
	providers: RunnerProviders,
): ReadonlySet<ModelProviderId> {
	return new Set(
		ApiKeyVendorSchema.options.filter((vendor) =>
			providerKeyFor(providers, vendor),
		),
	);
}

/** Provider wiring from the installation and the organization's enabled sources. */
export function wiredProviders(
	env: ModelCatalogEnv,
	providers: RunnerProviders,
): ReadonlySet<ModelProviderId> {
	const wired = new Set(organizationKeyVendors(providers));
	const gatewayByok = Boolean(
		env.AI_GATEWAY_ACCOUNT_ID?.trim() &&
		env.AI_GATEWAY_LLM_ID?.trim() &&
		env.CF_AI_GATEWAY_TOKEN?.trim(),
	);
	const azureEndpoint = Boolean(
		env.AZURE_OPENAI_RESOURCE?.trim() || env.AZURE_OPENAI_BASE_URL?.trim(),
	);
	if (gatewayByok && azureEndpoint && env.AZURE_CHAT_DEPLOYMENT?.trim()) {
		wired.add("azure-openai");
	}
	if (resolveBedrockGateway(env as BedrockEnv)) wired.add("aws-bedrock");
	if (env.AI) wired.add("workers-ai");
	if (localModelConfig(env)) wired.add("local-openai");
	if (gatewayByok) wired.add("cloudflare");
	if (
		Object.values(providers).some(
			(source) => source.enabled && source.kind === "gateway" && source.gateway,
		)
	)
		wired.add("gateway");
	return wired;
}

/** Resolve vendor details without returning a gateway address, headers or secret references. */
export function providerModelDetails(
	providers: RunnerProviders,
	model: ModelCatalogModel,
): Pick<ModelCatalogModel, "gatewayPrice" | "modelsDev"> {
	if (model.provider === "azure-openai") {
		const key = providerKeyFor(providers, model.provider, model.modelId)
			?.provider.apiKey;
		const modelId = modelsDevModelIdForApiKey(key, model.modelId);
		return modelId === model.modelId
			? {}
			: { modelsDev: { provider: model.provider, modelId } };
	}
	if (model.provider !== "gateway") return {};
	const gateway = gatewayForModelRef(providers, model.ref);
	if (!gateway) return {};
	const provider = modelsDevProviderFor(gateway.provider);
	const cost = gateway.provider.models[gateway.model]?.cost;
	return {
		...(provider ? { modelsDev: { provider, modelId: gateway.model } } : {}),
		...(cost?.input !== undefined && cost.output !== undefined
			? {
					gatewayPrice: {
						inputUsdPerMillion: cost.input,
						outputUsdPerMillion: cost.output,
					},
				}
			: {}),
	};
}
