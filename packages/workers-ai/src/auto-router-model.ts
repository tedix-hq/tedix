import { CLOUDFLARE_AUTO_MODEL_REF } from "@tedix/api-contract/schemas/model-catalog";
import { freezeProviderExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import { capOutputTokens } from "@tedix/api-contract/utils/output-token-limit";
import type { LanguageModel } from "ai";
import {
	captureCloudflareAutoRouting,
	openCloudflareAutoRouterResponse,
} from "./gateway-transport";
import { autoRouterSdkStream } from "./auto-router-stream";
import { autoRouterResponseMetadata } from "./auto-router-receipt";
import {
	autoRouterMessages,
	autoRouterToolChoice,
	autoRouterTools,
	streamedStructuredTool,
	structuredToolAsText,
} from "./auto-router-wire";
import {
	opensThinkingImplicitly,
	splitInlineThinking,
} from "./inline-thinking";
import { claude55RequestCapabilities } from "./model-capabilities";
import {
	authorizedProviderDispatch,
	type WorkersAiClient,
} from "./key-authorization";

type LanguageModelV2 = Extract<LanguageModel, { specificationVersion: "v2" }>;
type CallOptions = Parameters<LanguageModelV2["doGenerate"]>[0];
type GenerateResult = Awaited<ReturnType<LanguageModelV2["doGenerate"]>>;
type ModelContent = GenerateResult["content"][number];
type StreamResult = Awaited<ReturnType<LanguageModelV2["doStream"]>>;
type StreamPart =
	StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

interface AutoRouterWireResponse {
	choices?: Array<{
		finish_reason?: string;
		message?: {
			reasoning_content?: string;
			reasoning?: string;
			content?: string | null;
			tool_calls?: Array<{
				id?: string;
				function?: { name?: string; arguments?: string };
			}>;
		};
	}>;
	usage?: {
		prompt_tokens?: number;
		completion_tokens?: number;
		prompt_tokens_details?: { cached_tokens?: number };
		completion_tokens_details?: { reasoning_tokens?: number };
	};
}

export interface CloudflareAutoRouterModelOptions {
	gatewayId: string;
	attribution?: Record<string, string>;
	sessionId?: string;
	/** Prompt-prefix cache affinity; see CloudflareAutoRouterRequest. */
	affinityKey?: string;
	turnId?: string;
}

/** Authenticated, metered LanguageModelV2 for Cloudflare's adaptive router. */
export function cloudflareAutoRouterModel(
	client: WorkersAiClient,
	options: CloudflareAutoRouterModelOptions,
): LanguageModelV2 {
	if (
		!client.env.AI_GATEWAY_ACCOUNT_ID?.trim() ||
		!client.env.CF_AI_GATEWAY_TOKEN?.trim() ||
		!options.gatewayId.trim()
	) {
		throw new Error("Cloudflare Auto Router gateway is not configured");
	}

	const dispatch = async (call: CallOptions, stream = false) => {
		const capabilities = claude55RequestCapabilities(CLOUDFLARE_AUTO_MODEL_REF);
		const requestSignal = call.abortSignal;
		requestSignal?.throwIfAborted();
		const body: Record<string, unknown> = {
			model: CLOUDFLARE_AUTO_MODEL_REF,
			messages: autoRouterMessages(call.prompt),
		};
		const tools = autoRouterTools(call.tools);
		if (tools) body.tools = tools;
		const toolChoice = autoRouterToolChoice(call.toolChoice);
		if (toolChoice !== undefined) body.tool_choice = toolChoice;
		if (call.maxOutputTokens !== undefined)
			body.max_completion_tokens = call.maxOutputTokens;
		if (!capabilities?.dropSampling && call.temperature !== undefined)
			body.temperature = call.temperature;
		const structuredTool = stream ? streamedStructuredTool(call) : null;
		if (structuredTool) {
			// Streamed structured output rides a strict auto-selected tool: the compat
			// endpoint buffers `response_format: json_schema` streams (zero content
			// deltas) but streams tool arguments incrementally.
			body.tools = [structuredTool];
			body.tool_choice = "auto";
		} else if (call.responseFormat?.type === "json") {
			const format = call.responseFormat;
			body.response_format = format.schema
				? {
						type: "json_schema",
						json_schema: {
							name: format.name ?? "response",
							...(format.description
								? { description: format.description }
								: {}),
							schema: format.schema,
							strict:
								call.providerOptions?.cloudflareAutoRouter?.strictJsonSchema !==
								false,
						},
					}
				: { type: "json_object" };
		}
		const reasoningEffort =
			call.providerOptions?.cloudflareAutoRouter?.reasoningEffort;
		if (!capabilities?.dropThinking && reasoningEffort !== undefined)
			body.reasoning_effort = reasoningEffort;
		if (stream) {
			body.stream = true;
			body.stream_options = { include_usage: true };
		}
		const serialized = JSON.stringify(body);
		const autoRouting = captureCloudflareAutoRouting(client.env, body.messages);
		const execution = freezeProviderExecutionIdentity({
			provider: "workers-ai",
			autoRouting,
			requestModel: CLOUDFLARE_AUTO_MODEL_REF,
			gatewayAccountId: client.env.AI_GATEWAY_ACCOUNT_ID,
			gatewayId: options.gatewayId,
			transportKind: "gateway-https",
			apiKind: "workers-ai-chat",
			providerResource: null,
			providerOrigin: null,
			deployment: null,
		});
		requestSignal?.throwIfAborted();
		const authorization = await client.authorize({
			execution,
			model: CLOUDFLARE_AUTO_MODEL_REF,
			body: serialized,
			attribution: options.attribution,
			signal: requestSignal,
		});
		const dispatch = authorizedProviderDispatch(
			client.beforeDispatch,
			authorization,
			requestSignal,
		);
		dispatch.signal?.throwIfAborted();
		const response = await openCloudflareAutoRouterResponse(
			client.env,
			options.gatewayId,
			{
				body:
					authorization.maxOutputTokens === undefined
						? serialized
						: capOutputTokens(serialized, authorization.maxOutputTokens),
				autoRouting,
				attribution: authorization.attribution,
				sessionId: options.sessionId,
				affinityKey: options.affinityKey,
				turnId: options.turnId,
				signal: dispatch.signal,
			},
			dispatch.beforeDispatch,
		);
		return authorization.observeRouterResponse?.(response) ?? response;
	};
	const generate = async (call: CallOptions) => {
		const response = await dispatch(call);
		const data = (await response.json()) as AutoRouterWireResponse;
		const providerMetadata = autoRouterResponseMetadata(response.headers);
		const message = data.choices?.[0]?.message;
		const content: ModelContent[] = [];
		const providerReasoning = message?.reasoning_content ?? message?.reasoning;
		// Separate provider reasoning means content is the reply as sent.
		const split =
			typeof message?.content === "string"
				? providerReasoning
					? { text: message.content, reasoning: "" }
					: splitInlineThinking(
							message.content,
							opensThinkingImplicitly(
								response.headers.get("cf-aig-routed-model"),
							),
						)
				: { text: "", reasoning: "" };
		const reasoning = `${providerReasoning ?? ""}${split.reasoning}`;
		if (reasoning) content.push({ type: "reasoning", text: reasoning });
		if (split.text.length > 0) content.push({ type: "text", text: split.text });
		for (const [index, toolCall] of (message?.tool_calls ?? []).entries()) {
			content.push({
				type: "tool-call",
				toolCallId: toolCall.id ?? `call_${index}`,
				toolName: toolCall.function?.name ?? "",
				input: toolCall.function?.arguments ?? "{}",
			});
		}
		return {
			content,
			finishReason:
				data.choices?.[0]?.finish_reason === "length"
					? ("length" as const)
					: data.choices?.[0]?.finish_reason === "tool_calls"
						? ("tool-calls" as const)
						: data.choices?.[0]?.finish_reason === "content_filter"
							? ("content-filter" as const)
							: data.choices?.[0]?.finish_reason === "stop"
								? ("stop" as const)
								: ("unknown" as const),
			usage: {
				inputTokens: data.usage?.prompt_tokens,
				outputTokens: data.usage?.completion_tokens,
				cachedInputTokens: data.usage?.prompt_tokens_details?.cached_tokens,
				reasoningTokens:
					data.usage?.completion_tokens_details?.reasoning_tokens,
				totalTokens:
					typeof data.usage?.prompt_tokens === "number" &&
					typeof data.usage?.completion_tokens === "number"
						? data.usage.prompt_tokens + data.usage.completion_tokens
						: undefined,
			},
			providerMetadata,
			warnings: [],
		};
	};

	return {
		specificationVersion: "v2",
		provider: "cloudflare-auto",
		modelId: CLOUDFLARE_AUTO_MODEL_REF,
		supportedUrls: {},
		doGenerate: generate,
		async doStream(call) {
			const structured = streamedStructuredTool(call) !== null;
			if (structured || call.responseFormat?.type !== "json") {
				const response = await dispatch(call, true);
				if (
					!response.body ||
					!response.headers.get("content-type")?.includes("text/event-stream")
				) {
					await response.body?.cancel();
					throw new Error("Auto Router did not return an event stream");
				}
				const stream = autoRouterSdkStream(
					response.body,
					autoRouterResponseMetadata(response.headers),
					opensThinkingImplicitly(response.headers.get("cf-aig-routed-model")),
				);
				return { stream: structured ? structuredToolAsText(stream) : stream };
			}
			// Schemaless JSON mode requires a complete validated response.
			const result = await generate(call);
			const stream = new ReadableStream<StreamPart>({
				start(controller) {
					controller.enqueue({
						type: "stream-start",
						warnings: result.warnings,
					});
					let textIndex = 0;
					for (const part of result.content) {
						if (part.type === "text") {
							const id = `txt-${textIndex++}`;
							controller.enqueue({ type: "text-start", id });
							controller.enqueue({ type: "text-delta", id, delta: part.text });
							controller.enqueue({ type: "text-end", id });
						} else if (part.type === "reasoning") {
							const id = `reasoning-${textIndex++}`;
							controller.enqueue({ type: "reasoning-start", id });
							controller.enqueue({
								type: "reasoning-delta",
								id,
								delta: part.text,
							});
							controller.enqueue({ type: "reasoning-end", id });
						} else if (part.type === "tool-call") {
							controller.enqueue({
								type: "tool-input-start",
								id: part.toolCallId,
								toolName: part.toolName,
							});
							controller.enqueue({
								type: "tool-input-delta",
								id: part.toolCallId,
								delta: part.input,
							});
							controller.enqueue({
								type: "tool-input-end",
								id: part.toolCallId,
							});
							controller.enqueue(part);
						}
					}
					controller.enqueue({
						type: "finish",
						finishReason: result.finishReason,
						usage: result.usage,
						providerMetadata: result.providerMetadata,
					});
					controller.close();
				},
			});
			return { stream };
		},
	};
}
