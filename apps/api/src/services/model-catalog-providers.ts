import type { ModelProviderId } from "@tedix/api-contract/schemas/model-catalog";
import type { ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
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

export interface ModelCatalogEnv extends Omit<BedrockEnv, "AI"> {
	AI?: unknown;
	AZURE_OPENAI_RESOURCE?: string;
	AZURE_OPENAI_BASE_URL?: string;
	AZURE_CHAT_DEPLOYMENT?: string;
}

/**
 * Which providers the serving Worker can reach, derived from presence checks.
 * The organization's Azure key brings its own endpoint. Tedix-paid Azure
 * requires its resource, deployment and authenticated gateway. Workers AI
 * needs only the AI binding. Anthropic, OpenAI and Google use the gateway
 * with an organization's own key. Google Vertex is not wired.
 */
export function wiredProviders(
	env: ModelCatalogEnv,
	providers?: RunnerProviders,
): ReadonlySet<ModelProviderId> {
	const wired = new Set<ModelProviderId>();
	const gatewayByok = Boolean(
		env.AI_GATEWAY_ACCOUNT_ID?.trim() &&
		env.AI_GATEWAY_LLM_ID?.trim() &&
		env.CF_AI_GATEWAY_TOKEN?.trim(),
	);
	const azureEndpoint = Boolean(
		env.AZURE_OPENAI_RESOURCE?.trim() || env.AZURE_OPENAI_BASE_URL?.trim(),
	);
	if (
		(gatewayByok &&
			azureEndpoint &&
			Boolean(env.AZURE_CHAT_DEPLOYMENT?.trim())) ||
		(providers && providerKeyFor(providers, "azure-openai"))
	) {
		wired.add("azure-openai");
	}
	if (resolveBedrockGateway(env as BedrockEnv)) wired.add("aws-bedrock");
	if (env.AI) wired.add("workers-ai");
	if (gatewayByok) {
		wired.add("cloudflare");
		wired.add("anthropic");
		wired.add("openai");
		wired.add("google");
	}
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
