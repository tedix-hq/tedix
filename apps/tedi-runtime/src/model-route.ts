import {
	findCatalogEntry,
	parseModelRef,
	type ModelCatalogEntry,
} from "@tedix/api-contract/schemas/model-catalog";
import {
	localModelConfig,
	type LocalModelEnv,
} from "@tedix/api-contract/schemas/local-model";
import { bedrockAdmissionRoute } from "@tedix/workers-ai/bedrock";
import {
	isVendorKeyModelProvider,
	type VendorKeyModelProvider,
	vendorKeyRoute,
} from "@tedix/workers-ai/vendor-key";
import { workersAiGatewayTransport } from "@tedix/workers-ai/workers-ai-gateway";
import { azureBaseUrl, azureGatewayTransport, type AzureChatEnv } from "./llm";

/** Private execution value; never serialize its environment or credentials into a run. */
export type ResolvedModelRoute = (
	| {
			apiType: "aws-bedrock";
			bedrock: ReturnType<typeof bedrockAdmissionRoute>;
	  }
	| {
			apiType: "local-openai";
			local: NonNullable<ReturnType<typeof localModelConfig>>;
	  }
	| {
			apiType:
				| "azure-responses"
				| "workers-ai"
				| "cloudflare-auto"
				| VendorKeyModelProvider
				| "gateway";
	  }
) & {
	baseUrl: string;
	auth:
		| "gateway-byok"
		| "account-binding"
		| "gateway-token"
		| "organization-key"
		| "this-computer";
	credentialRef: string;
	modelRef: string;
	modelId: string;
	environment: Readonly<AzureChatEnv>;
	/** A Workers AI model the organization's own key pays (Settings > Providers). */
	ownKey?: boolean;
};

class CloudflareAutoConfigurationError extends Error {
	constructor() {
		super(
			"cloudflare/auto requires AI_GATEWAY_ACCOUNT_ID and AI_GATEWAY_LLM_ID",
		);
		this.name = "CloudflareAutoConfigurationError";
	}
}

/**
 * Resolve platform wiring once for either a primary or a fallback selection.
 * A model on the organization's own gateway needs the organization's catalog,
 * whose entry names the gateway's address.
 */
export function resolveModelRoute(
	env: AzureChatEnv,
	modelRef: string,
	catalog?: readonly ModelCatalogEntry[],
): ResolvedModelRoute {
	const parsed = parseModelRef(modelRef);
	if (!parsed) throw new Error("Invalid model route");
	const environment = Object.freeze({ ...env });
	if (parsed.provider === "aws-bedrock") {
		const bedrock = bedrockAdmissionRoute(environment, parsed.modelId);
		return {
			apiType: "aws-bedrock",
			bedrock,
			baseUrl: bedrock.transport?.providerRoot ?? bedrock.baseURL,
			auth: bedrock.transport ? "gateway-byok" : "organization-key",
			credentialRef: "admission:aws-bedrock",
			modelRef,
			modelId: parsed.modelId,
			environment,
		};
	}
	if (parsed.provider === "local-openai") {
		const local = localModelConfig(environment as LocalModelEnv);
		if (!local?.ids.includes(parsed.modelId))
			throw new Error("This model does not run on this computer");
		return {
			apiType: "local-openai",
			local,
			baseUrl: local.baseUrl,
			auth: "this-computer",
			credentialRef: "env:TEDIX_LOCAL_MODEL_API_KEY",
			modelRef,
			modelId: parsed.modelId,
			environment,
		};
	}
	if (parsed.provider === "gateway") {
		const baseUrl = findCatalogEntry(modelRef, catalog)?.gatewayBaseUrl;
		if (!baseUrl)
			throw new Error("This model's gateway is not on for the organization");
		return {
			apiType: "gateway",
			baseUrl,
			auth: "organization-key",
			credentialRef: `organization-secret:${modelRef.split("/", 2).join("/")}`,
			modelRef,
			// The gateway's own model id, after `<gateway name>/`.
			modelId: parsed.modelId.slice(parsed.modelId.indexOf("/") + 1),
			environment,
		};
	}
	if (isVendorKeyModelProvider(parsed.provider)) {
		const route = vendorKeyRoute(environment, parsed.provider, parsed.modelId);
		if (!route)
			throw new Error(`${parsed.provider} has an invalid vendor model route`);
		return {
			apiType: parsed.provider,
			baseUrl: route.baseURL,
			auth: "organization-key",
			credentialRef: `organization-secret:${parsed.provider}`,
			modelRef,
			modelId: parsed.modelId,
			environment,
		};
	}
	if (parsed.provider === "azure-openai") {
		const tenant =
			findCatalogEntry(modelRef, catalog)?.payer === "tenant" ||
			!azureGatewayTransport(environment);
		return {
			apiType: "azure-responses",
			baseUrl: azureBaseUrl(environment),
			auth: tenant ? "organization-key" : "gateway-byok",
			credentialRef: tenant
				? "organization-secret:azure-openai"
				: "gateway-stored:azure-openai",
			modelRef,
			modelId: parsed.modelId,
			environment,
		};
	}
	if (modelRef === "cloudflare/auto") {
		const account = environment.AI_GATEWAY_ACCOUNT_ID?.trim();
		const gateway = environment.AI_GATEWAY_LLM_ID?.trim();
		if (!account || !gateway) throw new CloudflareAutoConfigurationError();
		return {
			apiType: "cloudflare-auto",
			baseUrl: `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(account)}/${encodeURIComponent(gateway)}/compat`,
			auth: "gateway-token",
			credentialRef: "env:CF_AI_GATEWAY_TOKEN",
			modelRef,
			modelId: parsed.modelId,
			environment,
		};
	}
	if (parsed.provider !== "workers-ai")
		throw new Error("Unsupported model route API");
	const transport = workersAiGatewayTransport(environment);
	// The organization's catalog marks a model its own key pays; admission
	// moves such a call to the key's account, so no Tedix route is needed.
	const ownKey =
		parsed.modelId.startsWith("@cf/") &&
		findCatalogEntry(modelRef, catalog)?.payer === "tenant";
	return {
		apiType: "workers-ai",
		baseUrl: transport?.providerRoot ?? "binding://workers-ai",
		auth:
			!transport || transport.kind === "binding"
				? "account-binding"
				: "gateway-byok",
		credentialRef:
			transport?.kind === "https" ? "env:CF_WORKERS_AI_TOKEN" : "binding:AI",
		modelRef,
		modelId: parsed.modelId,
		environment,
		...(ownKey ? { ownKey } : {}),
	};
}
