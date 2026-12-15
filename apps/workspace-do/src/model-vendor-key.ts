import type { Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import {
	vendorKeyExecutionIdentity,
	type VendorKeyProvider,
} from "@tedix/api-contract/schemas/provider-execution";
import { resolveAiGatewayTransport } from "@tedix/workers-ai/gateway-transport";
import {
	admittedProviderFetch,
	type InferenceAdmissionPort,
	type InferenceRefusedError,
	type WorkspaceModelCall,
} from "./admission";
import type { ModelPort } from "./model";
import {
	configured,
	requestContext,
	type WorkspaceModelEnv,
} from "./model-support";

const anthropicMessages = anthropicMessagesApi();
const openaiResponses = openAIResponsesApi();
const googleGenerativeAI = googleGenerativeAIApi();

/** Tedix's AI Gateway route to Anthropic, OpenAI or the Gemini API, when the gateway is configured. */
export function vendorKeyTransport(
	env: WorkspaceModelEnv,
	vendor: VendorKeyProvider,
) {
	const gateway = configured(env.AI_GATEWAY_LLM_ID);
	const account = configured(env.AI_GATEWAY_ACCOUNT_ID);
	const transport =
		gateway && account
			? resolveAiGatewayTransport(
					{
						...env,
						AI_GATEWAY_ACCOUNT_ID: account,
						CF_AI_GATEWAY_TOKEN: configured(env.CF_AI_GATEWAY_TOKEN),
					},
					gateway,
					vendor,
				)
			: null;
	return transport && { transport, gateway: gateway!, account: account! };
}

/**
 * An Anthropic, OpenAI or Gemini model on the organization's own key
 * (Settings > Providers). Admission hands the key out per call and refuses a
 * call when the organization has none, so these models cost Tedix credits
 * nothing.
 */
export function createVendorKeyModel(
	env: WorkspaceModelEnv,
	call: WorkspaceModelCall,
	admission: InferenceAdmissionPort,
	vendor: VendorKeyProvider,
	modelId: string,
	supportsImages = false,
): ModelPort {
	const route = vendorKeyTransport(env, vendor);
	if (!route)
		throw new Error(
			`${vendor} chat requires Tedix's AI Gateway to be configured`,
		);
	const { transport } = route;
	const execution = vendorKeyExecutionIdentity({
		provider: vendor,
		model: modelId,
		gatewayAccountId: route.account,
		gatewayId: route.gateway,
		transportKind: transport.kind,
	});
	const common = {
		id: modelId,
		name: modelId,
		provider: vendor,
		input: supportsImages ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 200_000,
		maxTokens: 16_000,
		headers: { "cf-aig-authorization": `Bearer ${transport.authorization}` },
	} as const;
	const model =
		vendor === "anthropic"
			? ({
					...common,
					api: "anthropic-messages",
					// The gateway's anthropic root is api.anthropic.com.
					baseUrl: transport.providerRoot,
				} as Model<"anthropic-messages">)
			: vendor === "google-ai-studio"
				? ({
						...common,
						api: "google-generative-ai",
						// The gateway's google-ai-studio root is
						// generativelanguage.googleapis.com.
						baseUrl: `${transport.providerRoot}/v1beta`,
					} as Model<"google-generative-ai">)
				: ({
						...common,
						api: "openai-responses",
						// The gateway's openai root is api.openai.com/v1.
						baseUrl: transport.providerRoot,
					} as Model<"openai-responses">);
	const api =
		vendor === "anthropic"
			? anthropicMessages
			: vendor === "google-ai-studio"
				? googleGenerativeAI
				: openaiResponses;
	let responseMetadata: { model?: string; usageReported: boolean } = {
		usageReported: false,
	};
	let refusal: InferenceRefusedError | null = null;
	return {
		// The catalog names Gemini API models `google/<model>`.
		id: `${vendor === "google-ai-studio" ? "google" : vendor}/${modelId}`,
		supportsImages,
		contextWindow: model.contextWindow,
		maxOutputTokens: model.maxTokens,
		responseMetadata: () => responseMetadata,
		admissionRefusal: () => refusal?.message ?? null,
		stream(context, options) {
			responseMetadata = { usageReported: false };
			refusal = null;
			const maxTokens = options?.maxTokens ?? model.maxTokens;
			return api.streamSimple(
				model as Model<"anthropic-messages">,
				requestContext(context),
				{
					// The organization's key replaces this in the admitted fetch.
					apiKey: "organization-key",
					signal: options?.signal,
					maxTokens,
					onProviderStreamEvent(data) {
						const event = data as {
							message?: { model?: unknown; usage?: unknown };
							response?: { model?: unknown; usage?: unknown };
							usage?: unknown;
							// Gemini stream chunks.
							modelVersion?: unknown;
							usageMetadata?: unknown;
						};
						const source = event.message ?? event.response;
						const answeredBy = source?.model ?? event.modelVersion;
						if (typeof answeredBy === "string")
							responseMetadata.model = answeredBy;
						if (source?.usage || event.usage || event.usageMetadata)
							responseMetadata.usageReported = true;
					},
					async fetch(input, init) {
						// The SDK retries a failed fetch; a refusal stands for the stream.
						if (refusal) throw refusal;
						const request = new Request(input, init);
						request.headers.delete("authorization");
						request.headers.delete("x-api-key");
						request.headers.delete("api-key");
						request.headers.delete("x-goog-api-key");
						request.headers.set("cf-aig-collect-log", "true");
						return admittedProviderFetch({
							admission,
							call,
							execution,
							request,
							maxOutputTokens: maxTokens,
							send: (admitted) => transport.fetch(admitted),
							onRefused: (error) => {
								refusal = error;
							},
						});
					},
				} as SimpleStreamOptions,
			);
		},
	};
}
