/**
 * Organization model route adapter ("model-route" capability).
 *
 * Turns a tenant-published route — an OpenAI-compatible Chat Completions
 * endpoint plus a credential REFERENCE resolved by the caller into the
 * organization's own key — into a `LanguageModelV2`. The call-time egress
 * rules from Work 2acc5d63 live here: HTTPS only, no redirects, no IP
 * literals, no localhost or private-style names, none of our own hosts, and
 * only the organization's key is sent — the platform key is never attached.
 */

import {
	modelRouteTargetBlockReason,
	type TenantModelRoute,
} from "@tedix/api-contract/schemas/model-route";
import type { LanguageModel } from "ai";

type LanguageModelV2 = Extract<LanguageModel, { specificationVersion: "v2" }>;

type CallOptions = Parameters<LanguageModelV2["doGenerate"]>[0];
type GenerateResult = Awaited<ReturnType<LanguageModelV2["doGenerate"]>>;
type ModelContent = GenerateResult["content"][number];
type Usage = GenerateResult["usage"];
type FinishReason = GenerateResult["finishReason"];
type CallWarning = GenerateResult["warnings"][number];
type StreamResult = Awaited<ReturnType<LanguageModelV2["doStream"]>>;
type StreamPart =
	StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

export class TenantModelRouteError extends Error {
	readonly routeId: string;
	constructor(routeId: string, message: string) {
		super(`Model route ${routeId}: ${message}`);
		this.name = "TenantModelRouteError";
		this.routeId = routeId;
	}
}

// --- OpenAI chat wire shapes -------------------------------------------------

interface ChatMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string | null;
	tool_calls?: Array<{
		id: string;
		type: "function";
		function: { name: string; arguments: string };
	}>;
	tool_call_id?: string;
}

type ToolResultOutput = Extract<
	Extract<CallOptions["prompt"][number], { role: "tool" }>["content"][number],
	{ output: unknown }
>["output"];

function stringifyToolOutput(output: ToolResultOutput): string {
	switch (output.type) {
		case "text":
		case "error-text":
			return output.value;
		case "json":
		case "error-json":
			return JSON.stringify(output.value);
		case "content":
			return output.value
				.map((part) => (part.type === "text" ? part.text : "[media]"))
				.join("\n");
		default:
			return JSON.stringify(output);
	}
}

function toChatMessages(prompt: CallOptions["prompt"]): ChatMessage[] {
	const messages: ChatMessage[] = [];
	for (const message of prompt) {
		switch (message.role) {
			case "system":
				messages.push({ role: "system", content: message.content });
				break;
			case "user":
				messages.push({
					role: "user",
					content: message.content
						.map((part) => (part.type === "text" ? part.text : "[file]"))
						.join(""),
				});
				break;
			case "assistant": {
				const textChunks: string[] = [];
				const toolCalls: NonNullable<ChatMessage["tool_calls"]> = [];
				for (const part of message.content) {
					if (part.type === "text") textChunks.push(part.text);
					else if (part.type === "tool-call")
						toolCalls.push({
							id: part.toolCallId,
							type: "function",
							function: {
								name: part.toolName,
								arguments:
									typeof part.input === "string"
										? part.input
										: JSON.stringify(part.input ?? {}),
							},
						});
					else if (part.type === "tool-result")
						textChunks.push(
							`[result ${part.toolName}: ${stringifyToolOutput(part.output)}]`,
						);
				}
				messages.push({
					role: "assistant",
					content: textChunks.join("\n") || null,
					...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
				});
				break;
			}
			case "tool":
				for (const part of message.content) {
					messages.push({
						role: "tool",
						tool_call_id: part.toolCallId,
						content: stringifyToolOutput(part.output),
					});
				}
				break;
		}
	}
	return messages;
}

interface ChatCompletionResult {
	text: string;
	reasoning?: string;
	finishReason: "stop" | "length" | "tool-calls";
	toolCalls: Array<{ id: string; name: string; arguments: unknown }>;
	usage: {
		promptTokens: number | null;
		completionTokens: number | null;
	};
}

/**
 * The guarded fetch. Every call re-validates the target — a route revision is
 * immutable, but DNS and URL canonicalization are re-checked so a crafted
 * origin can never slip a redirect or credential-bearing URL through. Only
 * `authorization` (or the route's declared header) carries the org key.
 */
export async function tenantRouteChatCompletion(
	route: TenantModelRoute,
	input: {
		upstreamModelId: string;
		messages: ChatMessage[];
		tools?: Array<{
			type: "function";
			function: { name: string; description?: string; parameters: unknown };
		}>;
		toolChoice?: unknown;
		maxTokens?: number;
		temperature?: number;
		apiKey: string;
		signal?: AbortSignal;
		fetchImpl?: typeof fetch;
	},
): Promise<ChatCompletionResult> {
	const base = route.baseUrl.replace(/\/+$/, "");
	const url = `${base}/chat/completions`;
	const blocked = modelRouteTargetBlockReason(url);
	if (blocked) throw new TenantModelRouteError(route.id, blocked);
	const doFetch = input.fetchImpl ?? fetch;
	const headers = new Headers({ "content-type": "application/json" });
	const credential = input.apiKey.trim();
	if (!credential)
		throw new TenantModelRouteError(
			route.id,
			`credential reference ${route.auth.credentialRef} resolved to no secret`,
		);
	// Only the organization's own key leaves; platform credentials never apply.
	headers.set(
		route.auth.header,
		route.auth.header === "authorization" ? `Bearer ${credential}` : credential,
	);
	const response = await doFetch(url, {
		method: "POST",
		headers,
		redirect: "manual",
		signal: input.signal,
		body: JSON.stringify({
			model: input.upstreamModelId,
			messages: input.messages,
			...(input.tools?.length ? { tools: input.tools } : {}),
			...(input.tools?.length && input.toolChoice !== undefined
				? { tool_choice: input.toolChoice }
				: {}),
			...(input.maxTokens !== undefined ? { max_tokens: input.maxTokens } : {}),
			...(input.temperature !== undefined
				? { temperature: input.temperature }
				: {}),
			stream: false,
		}),
	});
	if (response.status >= 300 && response.status < 400) {
		throw new TenantModelRouteError(
			route.id,
			`route attempted a redirect (status ${response.status})`,
		);
	}
	if (!response.ok) {
		throw new TenantModelRouteError(
			route.id,
			`upstream answered ${response.status}`,
		);
	}
	let body: {
		choices?: Array<{
			message?: {
				content?: string | null;
				tool_calls?: Array<{
					id: string;
					type: "function";
					function?: { name?: string; arguments?: string };
				}>;
			};
			finish_reason?: string | null;
		}>;
		usage?: { prompt_tokens?: number; completion_tokens?: number };
	};
	try {
		body = (await response.json()) as typeof body;
	} catch {
		throw new TenantModelRouteError(route.id, "upstream returned no JSON body");
	}
	const choice = body.choices?.[0];
	const toolCalls = (choice?.message?.tool_calls ?? []).map((call) => ({
		id: call.id,
		name: call.function?.name ?? "",
		arguments: call.function?.arguments ?? {},
	}));
	return {
		text: choice?.message?.content ?? "",
		finishReason:
			choice?.finish_reason === "length"
				? "length"
				: toolCalls.length > 0 || choice?.finish_reason === "tool_calls"
					? "tool-calls"
					: "stop",
		toolCalls,
		usage: {
			promptTokens: body.usage?.prompt_tokens ?? null,
			completionTokens: body.usage?.completion_tokens ?? null,
		},
	};
}

function toUsage(usage: {
	promptTokens: number | null;
	completionTokens: number | null;
}): Usage {
	const inputTokens = usage.promptTokens ?? undefined;
	const outputTokens = usage.completionTokens ?? undefined;
	return {
		inputTokens,
		outputTokens,
		totalTokens:
			inputTokens !== undefined && outputTokens !== undefined
				? inputTokens + outputTokens
				: undefined,
	};
}

function toToolChoice(toolChoice: CallOptions["toolChoice"]): unknown {
	if (!toolChoice) return undefined;
	switch (toolChoice.type) {
		case "auto":
			return "auto";
		case "none":
			return "none";
		case "required":
			return "required";
		case "tool":
			return {
				type: "function",
				function: { name: toolChoice.toolName },
			};
		default:
			return undefined;
	}
}

async function generateOnce(
	route: TenantModelRoute,
	upstreamModelId: string,
	apiKey: string,
	options: CallOptions,
	fetchImpl?: typeof fetch,
): Promise<{
	content: ModelContent[];
	finishReason: FinishReason;
	usage: Usage;
	warnings: CallWarning[];
}> {
	const warnings: CallWarning[] = [];
	const tools: Array<{
		type: "function";
		function: { name: string; description?: string; parameters: unknown };
	}> = [];
	for (const tool of options.tools ?? []) {
		if (tool.type !== "function") {
			warnings.push({ type: "unsupported-tool", tool });
			continue;
		}
		tools.push({
			type: "function",
			function: {
				name: tool.name,
				description: tool.description,
				parameters: tool.inputSchema,
			},
		});
	}
	const messages = toChatMessages(options.prompt);
	if (options.responseFormat?.type === "json") {
		messages.unshift({
			role: "system",
			content: `Respond with only a JSON object conforming to this JSON Schema:\n${JSON.stringify(options.responseFormat.schema ?? {})}`,
		});
	}
	const result = await tenantRouteChatCompletion(route, {
		upstreamModelId,
		messages,
		...(tools.length > 0 ? { tools } : {}),
		toolChoice: toToolChoice(options.toolChoice),
		...(options.maxOutputTokens !== undefined
			? { maxTokens: options.maxOutputTokens }
			: {}),
		...(options.temperature !== undefined
			? { temperature: options.temperature }
			: {}),
		apiKey,
		...(options.abortSignal ? { signal: options.abortSignal } : {}),
		...(fetchImpl ? { fetchImpl } : {}),
	});
	const content: ModelContent[] = [];
	if (result.text.length > 0) content.push({ type: "text", text: result.text });
	for (const call of result.toolCalls) {
		content.push({
			type: "tool-call",
			toolCallId: call.id,
			toolName: call.name,
			input:
				typeof call.arguments === "string"
					? call.arguments
					: JSON.stringify(call.arguments ?? {}),
		});
	}
	return {
		content,
		finishReason: result.finishReason,
		usage: toUsage(result.usage),
		warnings,
	};
}

/**
 * A tenant-route `LanguageModelV2`. `apiKey` is the DECRYPTED organization
 * secret for `route.auth.credentialRef`; the caller resolves it, this adapter
 * only ever sends it to the declared route origin.
 */
export function tenantRouteChatModel(input: {
	route: TenantModelRoute;
	upstreamModelId: string;
	apiKey: string;
	fetchImpl?: typeof fetch;
}): LanguageModelV2 {
	const { route, upstreamModelId, apiKey, fetchImpl } = input;
	return {
		specificationVersion: "v2",
		provider: "tenant-route",
		modelId: `${route.id}/${upstreamModelId}`,
		supportedUrls: {},
		async doGenerate(options) {
			return generateOnce(route, upstreamModelId, apiKey, options, fetchImpl);
		},
		async doStream(options) {
			const { content, finishReason, usage, warnings } = await generateOnce(
				route,
				upstreamModelId,
				apiKey,
				options,
				fetchImpl,
			);
			const stream = new ReadableStream<StreamPart>({
				start(controller) {
					controller.enqueue({ type: "stream-start", warnings });
					let textIndex = 0;
					for (const part of content) {
						if (part.type === "text") {
							const id = `txt-${textIndex++}`;
							controller.enqueue({ type: "text-start", id });
							controller.enqueue({
								type: "text-delta",
								id,
								delta: part.text,
							});
							controller.enqueue({ type: "text-end", id });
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
					controller.enqueue({ type: "finish", finishReason, usage });
					controller.close();
				},
			});
			return { stream };
		},
	};
}
