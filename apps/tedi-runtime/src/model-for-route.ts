import type { LanguageModel } from "ai";
import {
	gatewayExecutionIdentity,
	localModelExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { cloudflareAutoRouterModel } from "@tedix/workers-ai/auto-router-model";
import { bedrockGatewayModel } from "@tedix/workers-ai/bedrock";
import { customerGatewayModel } from "@tedix/workers-ai/customer-gateway";
import {
	assertProviderDispatchReady,
	type ProviderBeforeDispatch,
} from "@tedix/workers-ai/gateway-transport";
import { localChatModel } from "@tedix/workers-ai/local-model";
import {
	isVendorKeyModelProvider,
	vendorKeyModel,
	vendorKeyRoute,
} from "@tedix/workers-ai/vendor-key";
import {
	aiGatewayRequestSignal,
	assertAiRequestSize,
	resolveAiRequestTimeoutMs,
} from "./ai-request-guard";
import { azureModel } from "./ai-sdk-adapter";
import { authorizeInferenceEntitlement } from "./billing-reservation-client";
import { recordGatewayUsage } from "./billing-usage-client";
import { aigMetadataRecord, aigMetadataHeader, type AigMetadata } from "./llm";
import type { ModelRequestTelemetry } from "./model-request-telemetry";
import type { ResolvedModelRoute } from "./model-route";
import { requestInferenceOriginGuard } from "./runtime-inference-origin";
import {
	workersAiClient,
	workersAiRuntimeModel,
	type WorkersAiEnv,
} from "./workers-ai-client";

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
				capsOutput: true,
			});
			if (admitted.restricted)
				throw new Error(
					"Bedrock BYOK does not accept organization provider credentials",
				);
			return {
				metadata: aigMetadataHeader(admitted.attribution)!,
				signal,
				beforeDispatch: admitted.beforeDispatch,
				maxOutputTokens: admitted.receipt.maxOutputTokens,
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
	if (route.apiType === "local-openai") {
		const env = route.environment;
		return localChatModel({
			local: route.local,
			model: route.modelId,
			authorize: async ({ body, signal }) => {
				assertAiRequestSize(body, env.TEDI_MAX_AI_REQUEST_BYTES);
				const admitted = await authorizeInferenceEntitlement(env, {
					execution: localModelExecutionIdentity(route.baseUrl, route.modelId),
					body,
					metadata,
					signal,
					beforeDispatch: requestInferenceOriginGuard(beforeDispatch),
				});
				assertProviderDispatchReady(admitted.beforeDispatch);
			},
		});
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
