import type { Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { azureOpenAIResponsesApi } from "@earendil-works/pi-ai/api/azure-openai-responses.lazy";
import {
	AZURE_ORGANIZATION_KEY_RESOURCE,
	azureDirectExecutionIdentity,
	azureExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import {
	admittedProviderFetch,
	type InferenceAdmissionPort,
	type InferenceRefusedError,
	type WorkspaceModelCall,
} from "./admission";
import type { ModelPort } from "./model";
import {
	type AzureGatewayEnv,
	configured,
	modelWithEffort,
	requestContext,
} from "./model-support";

// The lazy providers return the stream synchronously and load the OpenAI SDK
// on the first model call, keeping it out of Worker startup (Cloudflare 10021).
const azureResponses = azureOpenAIResponsesApi();

/** Tedix's authenticated gateway route for platform Azure. */
export function azureGatewayRouteConfigured(env: AzureGatewayEnv): boolean {
	return Boolean(
		configured(env.AI_GATEWAY_ACCOUNT_ID) &&
		configured(env.AI_GATEWAY_LLM_ID) &&
		configured(env.CF_AI_GATEWAY_TOKEN),
	);
}

/** Tedix's own Azure resource and deployment, which Tedix-paid calls run on. */
export function azureGatewayConfigured(env: AzureGatewayEnv): boolean {
	return Boolean(
		configured(env.AZURE_OPENAI_RESOURCE) &&
		configured(env.AZURE_CHAT_DEPLOYMENT) &&
		azureGatewayRouteConfigured(env),
	);
}

const AZURE_PREFIX = "azure-openai/";

/** The Azure deployment a model id names, or undefined for another provider. */
export function azureDeploymentOf(modelId: string): string | undefined {
	return modelId.startsWith(AZURE_PREFIX)
		? modelId.slice(AZURE_PREFIX.length) || undefined
		: undefined;
}

export function createAzureGatewayModel(
	env: AzureGatewayEnv,
	call: WorkspaceModelCall,
	admission: InferenceAdmissionPort,
	/** The deployment this call runs on; the configured one when not named. */
	deploymentName?: string,
	supportsImages = false,
): ModelPort {
	// Build the SDK request for admission. If Providers supplies the key,
	// admission returns the Azure destination that will actually receive it.
	const resource =
		configured(env.AZURE_OPENAI_RESOURCE) ?? AZURE_ORGANIZATION_KEY_RESOURCE;
	const deployment = deploymentName ?? configured(env.AZURE_CHAT_DEPLOYMENT);
	const account = configured(env.AI_GATEWAY_ACCOUNT_ID);
	const gateway = configured(env.AI_GATEWAY_LLM_ID);
	const token = configured(env.CF_AI_GATEWAY_TOKEN);
	if (!deployment)
		throw Object.assign(new Error("Workspace Azure model needs a deployment"), {
			code: "model_unavailable",
		});
	const platformGateway = account && gateway && token;
	// https://developers.cloudflare.com/ai-gateway/providers/azureopenai/
	// Lowercase, so the logged path matches the admitted execution's resource.
	const baseUrl = platformGateway
		? `https://gateway.ai.cloudflare.com/v1/${account}/${gateway}/azure-openai/${resource.toLowerCase()}/openai/v1`
		: `https://${AZURE_ORGANIZATION_KEY_RESOURCE}.openai.azure.com/openai/v1`;
	const model: Model<"azure-openai-responses"> = {
		id: deployment,
		name: deployment,
		api: "azure-openai-responses",
		provider: "azure-openai-responses",
		baseUrl,
		input: supportsImages ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 128_000,
		maxTokens: 16_000,
		headers: platformGateway
			? {
					"cf-aig-authorization": `Bearer ${token}`,
					"cf-aig-no-wholesale": "true",
				}
			: undefined,
	};
	let responseMetadata: { model?: string; usageReported: boolean } = {
		usageReported: false,
	};
	let refusal: InferenceRefusedError | null = null;
	return {
		responseMetadata: () => responseMetadata,
		admissionRefusal: () => refusal?.message ?? null,
		admissionRefusalCode: () => refusal?.code ?? null,
		id: `azure-openai/${deployment}`,
		supportsImages,
		contextWindow: model.contextWindow,
		maxOutputTokens: model.maxTokens,
		stream(context, options) {
			responseMetadata = { usageReported: false };
			refusal = null;
			const maxTokens = options?.maxTokens ?? model.maxTokens;
			const imageCount = supportsImages
				? context.messages.reduce(
						(count, message) =>
							count +
							((message.role === "user" || message.role === "toolResult") &&
							Array.isArray(message.content)
								? message.content.filter((part) => part.type === "image").length
								: 0),
						0,
					)
				: 0;
			const streamOptions: SimpleStreamOptions = {
				apiKey: "cloudflare-ai-gateway-byok",
				reasoning:
					options?.reasoningEffort === "none"
						? undefined
						: options?.reasoningEffort,
				onProviderStreamEvent: (data) => {
					const event = data as {
						response?: {
							model?: string;
							usage?: { input_tokens?: number; output_tokens?: number };
						};
					};
					if (typeof event.response?.model === "string")
						responseMetadata.model = event.response.model;
					const usage = event.response?.usage;
					if (
						usage &&
						[usage.input_tokens, usage.output_tokens].every(
							(count) =>
								typeof count === "number" &&
								Number.isFinite(count) &&
								count >= 0,
						)
					)
						responseMetadata.usageReported = true;
				},
				fetch: async (input, init) => {
					// The SDK retries a failed fetch; a refusal stands for the stream.
					if (refusal) throw refusal;
					const request = new Request(input, init);
					const url = new URL(request.url);
					// This endpoint uses the GA v1 path, not a dated preview version.
					url.searchParams.delete("api-version");
					// Provider credentials override the Gateway's stored BYOK key.
					request.headers.delete("api-key");
					request.headers.delete("authorization");
					return admittedProviderFetch({
						admission,
						call,
						execution: platformGateway
							? azureExecutionIdentity({
									url: url.href,
									model: deployment,
									accountId: account,
									gatewayId: gateway,
									transportKind: "https",
								})
							: azureDirectExecutionIdentity(deployment, "azure-responses"),
						request: new Request(url, request),
						maxOutputTokens: maxTokens,
						imageCount,
						send: (admitted) => fetch(admitted),
						onRefused: (error) => {
							refusal = error;
						},
					});
				},
				signal: options?.signal,
				maxTokens,
				azureBaseUrl: baseUrl,
				azureDeploymentName: deployment,
				azureApiVersion: configured(env.AZURE_OPENAI_API_VERSION) ?? "v1",
			} as SimpleStreamOptions;
			return azureResponses.streamSimple(
				modelWithEffort(model, options?.reasoningEffort),
				requestContext(context),
				streamOptions,
			);
		},
	};
}
