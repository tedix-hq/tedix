import type { Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import type { VendorKeyProvider } from "@tedix/api-contract/schemas/provider-execution";
import { fetchDirectVendorKey } from "@tedix/workers-ai/customer-gateway";
import { resolveVendorKeyRoute } from "@tedix/workers-ai/gateway-transport";
import {
	admittedProviderFetch,
	type InferenceAdmissionPort,
	type InferenceRefusedError,
	type WorkspaceModelCall,
} from "./admission";
import type { ModelPort } from "./model";
import {
	configured,
	modelWithEffort,
	requestContext,
	type WorkspaceModelEnv,
} from "./model-support";

const anthropicMessages = anthropicMessagesApi();
const openaiResponses = openAIResponsesApi();
const googleGenerativeAI = googleGenerativeAIApi();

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
	const route = resolveVendorKeyRoute(
		{
			...env,
			AI_GATEWAY_ACCOUNT_ID: configured(env.AI_GATEWAY_ACCOUNT_ID),
			AI_GATEWAY_LLM_ID: configured(env.AI_GATEWAY_LLM_ID),
			CF_AI_GATEWAY_TOKEN: configured(env.CF_AI_GATEWAY_TOKEN),
		},
		vendor,
		modelId,
	);
	if (!route)
		throw Object.assign(
			new Error(`${vendor} has an invalid vendor model route`),
			{ code: "model_unavailable" },
		);
	const { transport, execution, providerRoot } = route;
	const common = {
		id: modelId,
		name: modelId,
		provider: vendor,
		input: supportsImages ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 200_000,
		maxTokens: 16_000,
		...(transport
			? {
					headers: {
						"cf-aig-authorization": `Bearer ${transport.authorization}`,
					},
				}
			: {}),
	} as const;
	const model =
		vendor === "anthropic"
			? ({
					...common,
					api: "anthropic-messages",
					// The gateway's anthropic root is api.anthropic.com.
					baseUrl: providerRoot,
				} as Model<"anthropic-messages">)
			: vendor === "google-ai-studio"
				? ({
						...common,
						api: "google-generative-ai",
						// The gateway's google-ai-studio root is
						// generativelanguage.googleapis.com.
						baseUrl: `${providerRoot}/v1beta`,
					} as Model<"google-generative-ai">)
				: ({
						...common,
						api: "openai-responses",
						// The gateway's openai root is api.openai.com/v1.
						baseUrl: providerRoot,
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
		admissionRefusalCode: () => refusal?.code ?? null,
		stream(context, options) {
			responseMetadata = { usageReported: false };
			refusal = null;
			const maxTokens = options?.maxTokens ?? model.maxTokens;
			const effort = options?.reasoningEffort;
			const requestModel = modelWithEffort(model, effort);
			// Older Claude models use a thinking-token budget. Newer ones
			// take an effort directly via adaptive thinking.
			if (
				effort &&
				requestModel.api === "anthropic-messages" &&
				/^claude-(?:(?:opus|sonnet)-4-[6-9]|(?:opus|sonnet|haiku|fable)-[5-9])(?:-|$)/.test(
					modelId,
				)
			)
				requestModel.compat = {
					...requestModel.compat,
					forceAdaptiveThinking: true,
				};
			return api.streamSimple(
				requestModel as Model<"anthropic-messages">,
				requestContext(context),
				{
					// The organization's key replaces this in the admitted fetch.
					apiKey: "organization-key",
					reasoning: effort === "none" ? undefined : effort,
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

						return admittedProviderFetch({
							admission,
							call,
							execution,
							request,
							maxOutputTokens: maxTokens,
							classifyResidencyModality: true,
							send: (admitted, { executionId }) =>
								transport
									? transport.fetch(admitted)
									: fetchDirectVendorKey(admitted, vendor, (usage) => {
											return admission
												.recordGatewayUsage({
													...usage,
													organizationId: call.organizationId,
													executionId,
												})
												.catch(() => {
													console.warn(
														"[workspace-chat] direct vendor usage not recorded",
														{ executionId },
													);
												});
										}),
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
