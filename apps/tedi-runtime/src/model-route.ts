import type { LanguageModel } from "ai";
import {
	findCatalogEntry,
	parseModelRef,
	type ModelCatalogEntry,
} from "@tedix/api-contract/schemas/model-catalog";
import { gatewayExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import { customerGatewayModel } from "@tedix/workers-ai/customer-gateway";
import {
	bedrockGatewayModel,
	bedrockAdmissionRoute,
} from "@tedix/workers-ai/bedrock";
import type { ProviderBeforeDispatch } from "@tedix/workers-ai/gateway-transport";
import {
	isVendorKeyModelProvider,
	type VendorKeyModelProvider,
	vendorKeyModel,
	vendorKeyRoute,
} from "@tedix/workers-ai/vendor-key";
import { workersAiGatewayTransport } from "@tedix/workers-ai/workers-ai-gateway";
import { cloudflareAutoRouterModel } from "@tedix/workers-ai/auto-router-model";
import {
	aiGatewayRequestSignal,
	assertAiRequestSize,
	resolveAiRequestTimeoutMs,
} from "./ai-request-guard";
import { azureModel } from "./ai-sdk-adapter";
import { authorizeInferenceEntitlement } from "./billing-reservation-client";
import { recordGatewayUsage } from "./billing-usage-client";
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
export type ResolvedModelRoute = (
	| {
			apiType: "aws-bedrock";
			bedrock: ReturnType<typeof bedrockAdmissionRoute>;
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
		| "organization-key";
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
		return bedrockGatewayModel(route.bedrock, async (request) => {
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
				platformExecution: admitted.awsCredentials
					? undefined
					: admitted.receipt.providerExecution,
				record: route.bedrock.transport
					? undefined
					: (usage, success, startedAt) =>
							recordGatewayUsage(env, {
								organizationId: metadata?.orgId ?? "",
								executionId: admitted.receipt.executionId,
								usage,
								success,
								occurredAt: new Date(startedAt).toISOString(),
								callDurationMs: Date.now() - startedAt,
							}),
				ownKey: admitted.awsCredentials && {
					...admitted.awsCredentials,
					execution: admitted.execution,
				},
			};
		});
	}
	if (isVendorKeyModelProvider(route.apiType)) {
		const env = route.environment;
		return vendorKeyModel(
			vendorKeyRoute(env, route.apiType, route.modelId)!,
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
						admitted.restricted &&
						Boolean(admitted.receipt.providerKeyId) &&
						admitted.execution.transportKind ===
							request.execution.transportKind &&
						admitted.execution.provider === request.execution.provider &&
						admitted.execution.requestModel === request.execution.requestModel,
					recordDirectUsage: (usage) =>
						recordGatewayUsage(env, {
							...usage,
							organizationId: metadata?.orgId ?? "",
							executionId: admitted.receipt.executionId,
						}),
				};
			},
		);
	}
	if (route.apiType === "gateway") {
		const env = route.environment;
		const execution = gatewayExecutionIdentity({
			ref: route.modelRef,
			baseUrl: route.baseUrl,
			model: route.modelId,
		});
		return customerGatewayModel({
			baseUrl: route.baseUrl,
			model: route.modelId,
			authorize: async (request) => {
				assertAiRequestSize(request.body, env.TEDI_MAX_AI_REQUEST_BYTES);
				const signal = aiGatewayRequestSignal(
					[request.signal],
					resolveAiRequestTimeoutMs(env.TEDI_AI_REQUEST_TIMEOUT_MS),
				);
				const admitted = await authorizeInferenceEntitlement(env, {
					execution,
					body: request.body,
					metadata,
					signal,
					beforeDispatch: requestInferenceOriginGuard(beforeDispatch),
				});
				if (!admitted.gatewayApiKey)
					throw new Error("Gateway calls need the organization's own key");
				const occurredAt = new Date().toISOString();
				return {
					apiKey: admitted.gatewayApiKey,
					extraHeaders: admitted.gatewayHeaders ?? undefined,
					signal,
					beforeDispatch: admitted.beforeDispatch,
					record: (usage, success, callDurationMs) => {
						void recordGatewayUsage(env, {
							organizationId: metadata?.orgId ?? "",
							executionId: admitted.receipt.executionId,
							usage,
							success,
							occurredAt,
							callDurationMs: Math.round(callDurationMs),
						});
					},
				};
			},
		});
	}
	if (route.apiType === "workers-ai")
		return workersAiRuntimeModel(
			route.environment as WorkersAiEnv,
			route.modelId,
			metadata,
			beforeDispatch,
			route.ownKey,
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
