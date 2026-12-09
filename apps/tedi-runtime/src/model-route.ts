import type { LanguageModel } from "ai";
import { parseModelRef } from "@tedix/api-contract/schemas/model-catalog";
import {
	bedrockGatewayModel,
	bedrockGatewayRoute,
} from "@tedix/workers-ai/bedrock";
import type { ProviderBeforeDispatch } from "@tedix/workers-ai/gateway-transport";
import {
	vendorKeyGatewayModel,
	vendorKeyGatewayRoute,
} from "@tedix/workers-ai/vendor-key";
import { workersAiGatewayTransport } from "@tedix/workers-ai/transport";
import { cloudflareAutoRouterModel } from "@tedix/workers-ai/model-select";
import {
	aiGatewayRequestSignal,
	azureModel,
	resolveAiRequestTimeoutMs,
} from "./ai-sdk-adapter";
import { assertAiRequestSize } from "./ai-request-guard";
import { authorizeInferenceEntitlement } from "./billing-reservation-client";
import { requestInferenceOriginGuard } from "./runtime-inference-origin";
import {
	azureBaseUrl,
	azureGatewayTransport,
	aigMetadataRecord,
	aigMetadataHeader,
	type AigMetadata,
	type AzureChatEnv,
} from "./llm";
import {
	workersAiClient,
	workersAiRuntimeModel,
	type WorkersAiEnv,
} from "./workers-ai-client";
import type { ModelRequestTelemetry } from "./model-request-telemetry";

/** Private execution value; never serialize its environment or credentials into a run. */
export interface ResolvedModelRoute {
	apiType:
		| "azure-responses"
		| "aws-bedrock"
		| "workers-ai"
		| "cloudflare-auto"
		| "anthropic"
		| "openai";
	baseUrl: string;
	auth:
		| "gateway-byok"
		| "account-binding"
		| "gateway-token"
		| "organization-key";
	credentialRef: string;
	modelRef: string;
	modelId: string;
	environment: Readonly<AzureChatEnv>;
}

/** Resolve platform wiring once for either a primary or a fallback selection. */
export function resolveModelRoute(
	env: AzureChatEnv,
	modelRef: string,
): ResolvedModelRoute {
	const parsed = parseModelRef(modelRef);
	if (!parsed) throw new Error("Invalid model route");
	const environment = Object.freeze({ ...env });
	if (parsed.provider === "aws-bedrock") {
		const route = bedrockGatewayRoute(environment, parsed.modelId);
		if (!route)
			throw new Error("AWS Bedrock requires authenticated AI Gateway BYOK");
		return {
			apiType: "aws-bedrock",
			baseUrl: route.baseURL,
			auth: "gateway-byok",
			credentialRef: "gateway-stored:aws-bedrock",
			modelRef,
			modelId: parsed.modelId,
			environment,
		};
	}
	if (parsed.provider === "anthropic" || parsed.provider === "openai") {
		const route = vendorKeyGatewayRoute(
			environment,
			parsed.provider,
			parsed.modelId,
		);
		if (!route)
			throw new Error(`${parsed.provider} requires authenticated AI Gateway`);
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
		const transport = azureGatewayTransport(environment);
		if (!transport)
			throw new Error("Azure OpenAI requires authenticated AI Gateway BYOK");
		return {
			apiType: "azure-responses",
			baseUrl: azureBaseUrl(environment),
			auth: "gateway-byok",
			credentialRef: "gateway-stored:azure-openai",
			modelRef,
			modelId: parsed.modelId,
			environment,
		};
	}
	if (modelRef === "cloudflare/auto") {
		const account = environment.AI_GATEWAY_ACCOUNT_ID?.trim() ?? "";
		const gateway = environment.AI_GATEWAY_LLM_ID?.trim() ?? "";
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
	};
}

/** Both candidates keep the existing admission and billing adapters. */
export function modelForRoute(
	route: ResolvedModelRoute,
	metadata?: AigMetadata,
	onRequest?: (request: ModelRequestTelemetry) => void,
	beforeDispatch?: ProviderBeforeDispatch,
	promptCacheKey?: string | null,
): Exclude<LanguageModel, string> {
	if (route.apiType === "azure-responses")
		return azureModel(
			{ ...route.environment, AZURE_OPENAI_BASE_URL: route.baseUrl },
			metadata,
			onRequest,
			beforeDispatch,
		).responses(route.modelId);
	if (route.apiType === "aws-bedrock") {
		const env = route.environment;
		return bedrockGatewayModel(
			bedrockGatewayRoute(env, route.modelId)!,
			async (request) => {
				assertAiRequestSize(request.body, env.TEDI_MAX_AI_REQUEST_BYTES);
				const signal = aiGatewayRequestSignal(
					[request.signal],
					resolveAiRequestTimeoutMs(env.TEDI_AI_REQUEST_TIMEOUT_MS),
				);
				const admitted = await authorizeInferenceEntitlement(env, {
					...request,
					metadata,
					signal,
					beforeDispatch: requestInferenceOriginGuard(beforeDispatch),
				});
				if (admitted.restricted)
					throw new Error(
						"Bedrock BYOK does not accept organization provider credentials",
					);
				return {
					metadata: aigMetadataHeader(admitted.attribution)!,
					signal,
					beforeDispatch: admitted.beforeDispatch,
					ownKey: admitted.awsCredentials && {
						...admitted.awsCredentials,
						execution: admitted.execution,
					},
				};
			},
		);
	}
	if (route.apiType === "anthropic" || route.apiType === "openai") {
		const env = route.environment;
		return vendorKeyGatewayModel(
			vendorKeyGatewayRoute(env, route.apiType, route.modelId)!,
			async (request) => {
				assertAiRequestSize(request.body, env.TEDI_MAX_AI_REQUEST_BYTES);
				const signal = aiGatewayRequestSignal(
					[request.signal],
					resolveAiRequestTimeoutMs(env.TEDI_AI_REQUEST_TIMEOUT_MS),
				);
				const admitted = await authorizeInferenceEntitlement(env, {
					...request,
					metadata,
					signal,
					beforeDispatch: requestInferenceOriginGuard(beforeDispatch),
				});
				return {
					metadata: aigMetadataHeader(admitted.attribution)!,
					signal,
					beforeDispatch: admitted.beforeDispatch,
					applyProviderCredential: admitted.applyProviderCredential,
					hasKey:
						admitted.restricted && Boolean(admitted.receipt.providerKeyId),
				};
			},
		);
	}
	if (route.apiType === "workers-ai")
		return workersAiRuntimeModel(
			route.environment as WorkersAiEnv,
			route.modelId,
			metadata,
			beforeDispatch,
		);
	return cloudflareAutoRouterModel(
		workersAiClient(
			route.environment as WorkersAiEnv,
			beforeDispatch,
			metadata?.actingUserId,
		),
		{
			gatewayId: route.environment.AI_GATEWAY_LLM_ID?.trim() ?? "",
			...(metadata
				? { attribution: aigMetadataRecord(metadata) ?? undefined }
				: {}),
			...(metadata?.sessionKeyHash
				? { sessionId: metadata.sessionKeyHash }
				: {}),
			...(promptCacheKey ? { affinityKey: promptCacheKey } : {}),
		},
	);
}
