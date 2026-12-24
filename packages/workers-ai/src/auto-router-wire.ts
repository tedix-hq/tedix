import type { LanguageModel } from "ai";
import { meetsStrictSchemaRules } from "./model-capabilities";

type LanguageModelV2 = Extract<LanguageModel, { specificationVersion: "v2" }>;
type CallOptions = Parameters<LanguageModelV2["doGenerate"]>[0];
type StreamResult = Awaited<ReturnType<LanguageModelV2["doStream"]>>;
type StreamPart =
	StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

function stringifyToolOutput(output: {
	type: string;
	value?: unknown;
}): string {
	return typeof output.value === "string"
		? output.value
		: JSON.stringify(output.value ?? output);
}

export function autoRouterMessages(prompt: CallOptions["prompt"]): unknown[] {
	const messages: Array<Record<string, unknown>> = [];
	for (const message of prompt) {
		if (message.role === "system") {
			messages.push({ role: "system", content: message.content });
		} else if (message.role === "user") {
			messages.push({
				role: "user",
				content: message.content.map((part) => {
					if (part.type === "text") return { type: "text", text: part.text };
					if (part.type !== "file" || !part.mediaType.startsWith("image/"))
						throw new Error("Auto Router input media type is unsupported");
					let url: string;
					if (part.data instanceof URL) url = part.data.href;
					else {
						let base64: string;
						if (typeof part.data === "string") base64 = part.data;
						else {
							let binary = "";
							for (const byte of part.data) binary += String.fromCharCode(byte);
							base64 = btoa(binary);
						}
						url = `data:${part.mediaType};base64,${base64}`;
					}
					return { type: "image_url", image_url: { url } };
				}),
			});
		} else if (message.role === "assistant") {
			const text: string[] = [];
			const toolCalls: Array<Record<string, unknown>> = [];
			for (const part of message.content) {
				if (part.type === "text") text.push(part.text);
				else if (part.type === "tool-call") {
					toolCalls.push({
						id: part.toolCallId,
						type: "function",
						function: {
							name: part.toolName,
							arguments:
								typeof part.input === "string"
									? part.input
									: JSON.stringify(part.input),
						},
					});
				}
			}
			messages.push({
				role: "assistant",
				content: text.join("\n"),
				...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
			});
		} else if (message.role === "tool") {
			for (const part of message.content) {
				messages.push({
					role: "tool",
					tool_call_id: part.toolCallId,
					content: stringifyToolOutput(part.output),
				});
			}
		}
	}
	return messages;
}

export function autoRouterTools(
	tools: CallOptions["tools"],
): unknown[] | undefined {
	const mapped = (tools ?? []).flatMap((tool) =>
		tool.type === "function"
			? [
					{
						type: "function",
						function: {
							name: tool.name,
							description: tool.description,
							parameters: tool.inputSchema,
							...(meetsStrictSchemaRules(tool.inputSchema)
								? { strict: true }
								: {}),
						},
					},
				]
			: [],
	);
	return mapped.length > 0 ? mapped : undefined;
}

export function autoRouterToolChoice(
	choice: CallOptions["toolChoice"],
): unknown {
	if (!choice) return undefined;
	if (choice.type === "required" || choice.type === "tool") return "auto";
	return choice.type;
}

interface StructuredOutputTool {
	type: "function";
	function: {
		name: string;
		description?: string;
		parameters: unknown;
		strict: true;
	};
}

/**
 * A schema'd JSON stream (`streamObject`) becomes one strict tool whose
 * parameters are the schema. Only streams qualify: a non-streaming request
 * keeps `response_format: json_schema`, and a schemaless `json_object` request
 * has no parameters to force.
 */
export function streamedStructuredTool(
	call: CallOptions,
): StructuredOutputTool | null {
	const format = call.responseFormat;
	if (format?.type !== "json" || !format.schema) return null;
	if ((call.tools?.length ?? 0) > 0) return null;
	return {
		type: "function",
		function: {
			name: format.name ?? "response",
			...(format.description ? { description: format.description } : {}),
			parameters: format.schema,
			strict: true,
		},
	};
}

/**
 * Replay the forced tool's streamed arguments as the text deltas
 * `streamObject` parses. Assistant text is dropped (a model that answered in
 * prose instead of calling the tool yields no object, which the caller treats
 * as an empty stream); reasoning passes through; the tool-calls finish reason
 * reads as a normal stop.
 */
export function structuredToolAsText(
	stream: ReadableStream<StreamPart>,
): ReadableStream<StreamPart> {
	const id = "obj-0";
	return stream.pipeThrough(
		new TransformStream<StreamPart, StreamPart>({
			transform(part, controller) {
				switch (part.type) {
					case "tool-input-start":
						controller.enqueue({ type: "text-start", id });
						return;
					case "tool-input-delta":
						controller.enqueue({ type: "text-delta", id, delta: part.delta });
						return;
					case "tool-input-end":
						controller.enqueue({ type: "text-end", id });
						return;
					case "tool-call":
					case "text-start":
					case "text-delta":
					case "text-end":
						return;
					case "finish":
						controller.enqueue({
							...part,
							finishReason:
								part.finishReason === "tool-calls" ? "stop" : part.finishReason,
						});
						return;
					default:
						controller.enqueue(part);
				}
			},
		}),
	);
}
