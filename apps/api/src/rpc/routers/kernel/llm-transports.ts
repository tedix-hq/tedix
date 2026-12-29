import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
	localModelConfig,
	localModelFetch,
} from "@tedix/api-contract/schemas/local-model";
import { CLOUDFLARE_AUTO_MODEL_REF } from "@tedix/api-contract/schemas/model-catalog";
import type { ModelCatalogConfig } from "@tedix/api-contract/schemas/model-catalog-config";
import { modelRouteTargetBlockReason } from "@tedix/api-contract/schemas/model-route";
import {
	gatewayExecutionIdentity,
	localModelExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import type { gatewayForModelRef } from "@tedix/api-contract/utils/runner-providers";
import { trackCoreStoreWork } from "@tedix/db/core-store/scope";
import {
	bedrockAdmissionRoute,
	bedrockGatewayModel,
	bedrockGatewayRoute,
} from "@tedix/workers-ai/bedrock";
import {
	type GatewayCallUsage,
	tapGatewayUsage,
} from "@tedix/workers-ai/customer-gateway";
import { workersAiModel } from "@tedix/workers-ai/model";
import { cloudflareAutoRouterModel } from "@tedix/workers-ai/auto-router-model";
import { selectWorkersAiModel } from "@tedix/workers-ai/model-select";
import { usingWorkersAiGateway } from "@tedix/workers-ai/workers-ai-gateway";
import { vendorKeyModel, vendorKeyRoute } from "@tedix/workers-ai/vendor-key";
import type { LanguageModel } from "ai";
import { recordGatewayUsage } from "../../../services/gateway-usage";
import { reportApiCall } from "../../../services/ended-call-report";
import {
	applyKernelGatewayCredential,
	applyKernelProviderCredential,
	kernelBedrockOwnKey,
	kernelRegionalExecution,
	kernelOwnKeyExecution,
} from "./billing-execution";
import { reserveKernelBilling } from "./billing-reservation";
import {
	kernelGatewayMetadata,
	type KernelGatewayContext,
} from "./gateway-attribution";
import type { KernelEnv, SelectedKernelModel } from "./llm";
import { observeKernelModel } from "./llm-observation";
import {
	kernelWorkersAiClient,
	type KernelWorkersAiEnv,
} from "./workers-ai-client";

type KernelTransport = Pick<SelectedKernelModel, "model" | "pricingIdentity">;

export function kernelGatewayChatModel(
	env: KernelEnv,
	context: KernelGatewayContext & { organizationId: string },
	ref: string,
	gateway: NonNullable<ReturnType<typeof gatewayForModelRef>>,
): SelectedKernelModel | null {
	const url = `${gateway.baseUrl}/chat/completions`;
	if (modelRouteTargetBlockReason(url)) return null;
	const execution = gatewayExecutionIdentity({
		ref,
		baseUrl: gateway.baseUrl,
		model: gateway.model,
	});
	const attempts: SelectedKernelModel["attempts"] = [];
	const provider = createOpenAICompatible({
		name: "tenant-gateway",
		baseURL: gateway.baseUrl,
		supportsStructuredOutputs: true,
		includeUsage: true,
		fetch: async (target, init) => {
			if (String(target) !== url || init?.method !== "POST")
				throw new Error("Unexpected organization gateway request");
			init.signal?.throwIfAborted();
			const admitted = await reserveKernelBilling(env, {
				context: { ...context, executionAttempts: attempts },
				execution,
				body: init.body,
			});
			const headers = new Headers(init.headers);
			if (
				!applyKernelGatewayCredential(admitted, headers) ||
				!admitted.executionId
			)
				throw new Error("Organization gateway credentials were not admitted");
			init.signal?.throwIfAborted();
			const started = Date.now();
			const executionId = admitted.executionId;
			const record = (usage: GatewayCallUsage | null, success: boolean) => {
				const write = recordGatewayUsage(env, {
					organizationId: context.organizationId,
					executionId,
					usage,
					success,
					occurredAt: new Date(started).toISOString(),
					callDurationMs: Date.now() - started,
				}).catch((error) => {
					console.warn("[kernel] organization gateway usage not recorded", {
						executionId,
						error: error instanceof Error ? error.name : "unknown",
					});
				});
				trackCoreStoreWork(write);
			};
			let response: Response;
			try {
				response = await fetch(url, { ...init, headers, redirect: "manual" });
			} catch (error) {
				record(null, false);
				throw error;
			}
			if (!response.ok) {
				record(null, false);
				return response;
			}
			return tapGatewayUsage(response, (usage) => record(usage, true));
		},
	});
	return {
		modelRef: ref,
		model: observeKernelModel(provider.chatModel(gateway.model), attempts),
		pricingIdentity: execution,
		attempts,
		forOperation: () => kernelGatewayChatModel(env, context, ref, gateway)!,
	};
}

export function kernelVendorKeyModel(
	env: KernelEnv,
	gatewayContext: KernelGatewayContext,
	provider: Parameters<typeof vendorKeyRoute>[1],
	modelId: string,
): KernelTransport | null {
	const route = vendorKeyRoute(env, provider, modelId);
	if (!route) return null;
	const model = vendorKeyModel(route, async ({ execution, body }) => {
		const admitted = await reserveKernelBilling(env, {
			context: gatewayContext,
			execution,
			body,
		});
		const final = kernelOwnKeyExecution(admitted);
		const executionId = admitted.executionId;
		const { organizationId } = gatewayContext;
		return {
			metadata: JSON.stringify(kernelGatewayMetadata(admitted)),
			applyProviderCredential: (headers) => {
				applyKernelProviderCredential(admitted, headers);
			},
			hasKey:
				final?.provider === execution.provider &&
				final.requestModel === execution.requestModel &&
				final.transportKind === execution.transportKind,
			recordDirectUsage:
				executionId && organizationId
					? (usage) => {
							const write = recordGatewayUsage(env, {
								...usage,
								organizationId,
								executionId,
							})
								.catch((error) => {
									console.warn("[kernel] direct vendor usage not recorded", {
										executionId,
										error: error instanceof Error ? error.name : "unknown",
									});
								})
								.then(() => undefined);
							trackCoreStoreWork(write);
							return write;
						}
					: undefined,
		};
	});
	return { model, pricingIdentity: route.execution };
}

export function kernelLocalModel(
	env: KernelEnv,
	gatewayContext: KernelGatewayContext,
	modelId: string,
): KernelTransport | null {
	const local = localModelConfig(env);
	if (!local?.ids.includes(modelId)) return null;
	const execution = localModelExecutionIdentity(local.baseUrl, modelId);
	const provider = createOpenAICompatible({
		name: "local-openai",
		baseURL: local.baseUrl,
		// Send the route schema, so the server constrains small models to valid JSON.
		supportsStructuredOutputs: true,
		fetch: localModelFetch(local.baseUrl, local.apiKey, async (request) => {
			await reserveKernelBilling(env, {
				context: gatewayContext,
				execution,
				body: await request.clone().text(),
			});
		}),
	});
	return { model: provider.chatModel(modelId), pricingIdentity: execution };
}

export function kernelWorkersAiModel(
	env: KernelEnv,
	gatewayContext: KernelGatewayContext,
	modelRef: string,
	registeredModelId: string,
	catalog?: ModelCatalogConfig,
): KernelTransport | null {
	const workersAiEnv = env as KernelWorkersAiEnv;
	// The organization's own Workers AI key (Settings > Providers) needs no
	// Tedix route here: admission moves the call to the key's account.
	const ownKey =
		registeredModelId.startsWith("@cf/") &&
		Boolean(gatewayContext.ownKeyVendors?.has("workers-ai"));
	if (ownKey || workersAiEnv.AI || usingWorkersAiGateway(workersAiEnv)) {
		const modelId = resolveKernelWorkersAiModel(
			{
				...env,
				KERNEL_MODEL_REF: modelRef,
			},
			catalog,
		);
		return {
			model: workersAiModel(
				kernelWorkersAiClient(workersAiEnv, gatewayContext, undefined, ownKey),
				modelId,
			) as LanguageModel,
			pricingIdentity: env.AI_GATEWAY_ACCOUNT_ID?.trim()
				? {
						provider: "workers-ai",
						requestModel: modelId,
						gatewayAccountId: env.AI_GATEWAY_ACCOUNT_ID.trim(),
						gatewayId: env.AI_GATEWAY_LLM_ID?.trim() || null,
						transportKind: "workers-ai-binding",
						apiKind: "workers-ai-chat",
						providerResource: null,
						providerOrigin: null,
						deployment: null,
					}
				: null,
		};
	}
	return null;
}

export function kernelAutoModel(
	env: KernelEnv,
	gatewayContext: KernelGatewayContext,
	operationContext?: KernelGatewayContext | string,
): KernelTransport | null {
	const gatewayId = env.AI_GATEWAY_LLM_ID?.trim();
	const accountId = env.AI_GATEWAY_ACCOUNT_ID?.trim();
	if (gatewayId && accountId && env.CF_AI_GATEWAY_TOKEN?.trim()) {
		const model = cloudflareAutoRouterModel(
			kernelWorkersAiClient(env as KernelWorkersAiEnv, gatewayContext),
			{
				gatewayId,
				attribution: kernelGatewayMetadata(gatewayContext),
				...(typeof operationContext === "object" && operationContext?.sessionKey
					? { sessionId: operationContext.sessionKey }
					: {}),
			},
		);
		return {
			model: model as LanguageModel,
			pricingIdentity: {
				provider: "workers-ai",
				requestModel: CLOUDFLARE_AUTO_MODEL_REF,
				gatewayAccountId: accountId,
				gatewayId,
				transportKind: "gateway-https",
				apiKind: "workers-ai-chat",
				providerResource: null,
				providerOrigin: null,
				deployment: null,
			},
		};
	}
	return null;
}

export function kernelBedrockModel(
	env: KernelEnv,
	gatewayContext: KernelGatewayContext,
	modelId: string,
): KernelTransport | null {
	const ownKey = gatewayContext.ownKeyVendors?.has("aws-bedrock");
	// The organization's own key runs without Tedix's AI Gateway: admission
	// hands out its AWS account, region and credentials for a direct send.
	const route =
		bedrockGatewayRoute(env, modelId) ??
		(ownKey ? bedrockAdmissionRoute(env, modelId) : null);
	if (!route || (gatewayContext.providerSource && !route.tedixPaid && !ownKey))
		return null;
	const model = bedrockGatewayModel(route, async ({ execution, body }) => {
		const admitted = await reserveKernelBilling(env, {
			context: gatewayContext,
			execution,
			body,
		});
		if (kernelRegionalExecution(admitted))
			throw new Error(
				"Bedrock BYOK does not accept organization provider credentials",
			);
		const { executionId } = admitted;
		const { organizationId } = gatewayContext;
		return {
			metadata: JSON.stringify(kernelGatewayMetadata(admitted)),
			ownKey: kernelBedrockOwnKey(admitted),
			record:
				executionId && organizationId
					? async (usage, success, startedAt) => {
							if (route.transport) {
								if (success && usage)
									await reportApiCall(env, admitted, {
										inputTokens: usage.inputTokens,
										outputTokens: usage.outputTokens,
										cachedInputTokens: usage.cacheReadTokens ?? 0,
										cacheWriteTokens: usage.cacheWriteTokens ?? 0,
									});
								return;
							}
							const write = recordGatewayUsage(env, {
								organizationId,
								executionId,
								usage,
								success,
								occurredAt: new Date(startedAt).toISOString(),
								callDurationMs: Date.now() - startedAt,
							})
								.catch((error) => {
									console.warn("[kernel] direct Bedrock usage not recorded", {
										executionId,
										error: error instanceof Error ? error.name : "unknown",
									});
								})
								.then(() => undefined);
							trackCoreStoreWork(write);
							await write;
						}
					: undefined,
		};
	});
	return { model, pricingIdentity: route.execution };
}

/** Resolve a registered Workers AI ref using the installation default when needed. */
export function resolveKernelWorkersAiModel(
	env: KernelEnv,
	catalog?: ModelCatalogConfig,
): string {
	return selectWorkersAiModel(
		env.KERNEL_WORKERS_AI_MODEL?.trim() ||
			catalog?.defaults?.workersAiModelRef?.slice("workers-ai/".length) ||
			"",
		env.KERNEL_MODEL_REF,
		catalog?.entries,
	);
}
