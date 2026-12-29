import { base64Bytes } from "./base64-bytes";
import { claude55RequestCapabilities } from "@tedix/workers-ai/model-capabilities";
import type {
	LanguageModelV2CallOptions,
	LanguageModelV2Prompt,
	LanguageModelV3Prompt,
	LanguageModelV4Prompt,
	LanguageModelV4ToolResultPart,
	LanguageModelV2ToolResultPart,
	LanguageModelV3ToolResultPart,
	SharedV2ProviderOptions,
	SharedV3ProviderMetadata,
} from "@ai-sdk/provider";
import type { Message } from "@earendil-works/pi-ai";
import {
	getCurrentSystemPrompt,
	getCurrentTools,
} from "@earendil-works/pi-ai/utils/transcript";
import type { TedixSdkModel } from "./pi-model";

export function requestCapabilities(model: TedixSdkModel) {
	return claude55RequestCapabilities(
		model.provider === "cloudflare-auto"
			? "cloudflare/auto"
			: `${model.provider}/${model.modelId}`,
	);
}

export function normalizeClaude55Call(
	model: TedixSdkModel,
	call: LanguageModelV2CallOptions,
): LanguageModelV2CallOptions {
	const capabilities = requestCapabilities(model);
	if (!capabilities) return call;
	const providerOptions = structuredClone(call.providerOptions ?? {});
	const anthropic = providerOptions.anthropic;
	if (anthropic && typeof anthropic === "object" && !Array.isArray(anthropic)) {
		if (capabilities.dropThinking) delete anthropic.thinking;
		if (capabilities.dropManualThinkingBudget) {
			delete anthropic.budgetTokens;
			delete anthropic.budget_tokens;
			const thinking = anthropic.thinking;
			if (
				thinking &&
				typeof thinking === "object" &&
				!Array.isArray(thinking)
			) {
				const settings = thinking as Record<string, unknown>;
				delete settings.budgetTokens;
				delete settings.budget_tokens;
			}
		}
	}
	const cloudflare = providerOptions.cloudflareAutoRouter;
	if (
		capabilities.dropThinking &&
		cloudflare &&
		typeof cloudflare === "object" &&
		!Array.isArray(cloudflare)
	)
		delete cloudflare.reasoningEffort;
	const prompt: LanguageModelV2Prompt = [];
	for (const message of call.prompt) {
		if (message.role !== "assistant") {
			prompt.push(message);
			continue;
		}
		const content = message.content.filter((part) => part.type !== "reasoning");
		if (content.length > 0) prompt.push({ ...message, content });
	}
	return {
		...call,
		...(capabilities.dropSampling
			? { temperature: undefined, topP: undefined, topK: undefined }
			: {}),
		providerOptions,
		toolChoice:
			capabilities.rewriteForcedToolChoice &&
			(call.toolChoice?.type === "required" || call.toolChoice?.type === "tool")
				? { type: "auto" }
				: call.toolChoice,
		prompt,
	};
}

const SDK_OPTIONS_SIGNATURE = "tedix-sdk-options:v1:";

/** Opaque provider continuity metadata is persisted in Pi's durable signature slots. */
export function encodeSdkProviderOptions(
	options: SharedV2ProviderOptions | SharedV3ProviderMetadata | undefined,
): string | undefined {
	return options === undefined
		? undefined
		: SDK_OPTIONS_SIGNATURE + JSON.stringify(options);
}
export function decodeSdkProviderOptions(
	signature: string | undefined,
): SharedV2ProviderOptions | undefined {
	if (signature === undefined) return undefined;
	if (!signature.startsWith(SDK_OPTIONS_SIGNATURE))
		throw new Error(
			"Unmanaged provider signature requires an explicit migration adapter",
		);
	const parsed: unknown = JSON.parse(
		signature.slice(SDK_OPTIONS_SIGNATURE.length),
	);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		throw new Error("Invalid durable provider options");
	return parsed as SharedV2ProviderOptions;
}
export function mergeSdkProviderOptions(
	previous: string | undefined,
	next: SharedV2ProviderOptions | SharedV3ProviderMetadata | undefined,
): string | undefined {
	if (next === undefined) return previous;
	const options = decodeSdkProviderOptions(previous) ?? {};
	for (const [provider, fields] of Object.entries(
		decodeSdkProviderOptions(encodeSdkProviderOptions(next)) ?? {},
	))
		options[provider] = { ...options[provider], ...fields };
	return encodeSdkProviderOptions(options);
}

/**
 * Every tool call needs exactly one result straight after it. A turn that
 * was dropped, aborted or cut by compaction leaves a call without one, and
 * Azure refuses the replay ("No tool output found for function call"). An
 * unanswered call gets an error result; a result whose call is not in the
 * history is dropped.
 */
export function pairToolCalls(messages: readonly Message[]): Message[] {
	const result: Message[] = [];
	let pending: { id: string; name: string }[] = [];
	const close = () => {
		for (const call of pending)
			result.push({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: "No result provided" }],
				isError: true,
				timestamp: Date.now(),
			});
		pending = [];
	};
	for (const message of messages) {
		if (message.role === "toolResult") {
			const index = pending.findIndex((call) => call.id === message.toolCallId);
			if (index < 0) continue;
			pending.splice(index, 1);
			result.push(message);
			continue;
		}
		if (message.role === "system") {
			result.push(message);
			continue;
		}
		close();
		result.push(message);
		if (message.role === "assistant")
			pending = message.content.flatMap((part) =>
				part.type === "toolCall" ? [{ id: part.id, name: part.name }] : [],
			);
	}
	close();
	return result;
}

// Older Home turns may contain a full decoded file, even when dispatch
// failed. Limit only the replay copy so retries keep the current request
// and the stored conversation remains intact.
function replayHomeText(text: string) {
	if (text.length < 16_000) return text;
	const start = text.indexOf("Attached file (untrusted source): ");
	const end = text.lastIndexOf("\nEnd attached file.");
	if (start < 0 || end - start <= 16_000) return text;
	return (
		text.slice(0, start + 12_000).toWellFormed() +
		"\n[Earlier attachment excerpt shortened for replay.]\n" +
		text.slice(end - 4_000).toWellFormed()
	);
}

/** Replay positional system changes, retaining their instruction text and current tool declarations. */
export function piToSdkPrompt(messages: readonly Message[]): {
	prompt: LanguageModelV2Prompt;
	tools: NonNullable<LanguageModelV2CallOptions["tools"]>;
} {
	const prompt: LanguageModelV2Prompt = [];
	const system = getCurrentSystemPrompt(messages);
	if (system) prompt.push({ role: "system", content: system });
	const currentUser = messages.findLast((message) => message.role === "user");
	for (const message of pairToolCalls(messages)) {
		switch (message.role) {
			case "system":
				break;
			case "user": {
				const project = (text: string) =>
					message === currentUser ? text : replayHomeText(text);
				prompt.push({
					role: "user",
					content:
						typeof message.content === "string"
							? [{ type: "text", text: project(message.content) }]
							: message.content.map((part) =>
									part.type === "text"
										? { type: "text", text: project(part.text) }
										: {
												type: "file",
												data: base64Bytes(part.data),
												mediaType: part.mimeType,
											},
								),
				});
				break;
			}
			case "assistant":
				prompt.push({
					role: "assistant",
					content: message.content.map((part) => {
						if (part.type === "text")
							return {
								type: "text",
								text: part.text,
								providerOptions: decodeSdkProviderOptions(part.textSignature),
							};
						if (part.type === "thinking")
							return {
								type: "reasoning",
								text: part.thinking,
								providerOptions: decodeSdkProviderOptions(
									part.thinkingSignature,
								),
							};
						return {
							type: "tool-call",
							toolCallId: part.id,
							toolName: part.name,
							input: part.arguments,
							providerOptions: decodeSdkProviderOptions(part.thoughtSignature),
						};
					}),
				});
				break;
			case "toolResult":
				prompt.push({
					role: "tool",
					content: [
						{
							type: "tool-result",
							toolCallId: message.toolCallId,
							toolName: message.toolName,
							output: message.isError
								? {
										type: "error-text",
										value: message.content
											.filter((part) => part.type === "text")
											.map((part) => part.text)
											.join("\n"),
									}
								: {
										type: "content",
										value: message.content.map((part) =>
											part.type === "text"
												? { type: "text", text: part.text }
												: {
														type: "media",
														data: part.data,
														mediaType: part.mimeType,
													},
										),
									},
						},
					],
				});
				break;
		}
	}
	return { prompt, tools: piToSdkTools(messages) };
}

/** The current tool declarations alone, without translating the transcript. */
export function piToSdkTools(
	messages: readonly Message[],
): NonNullable<LanguageModelV2CallOptions["tools"]> {
	return [...getCurrentTools(messages)]
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
		.map((tool) => ({
			type: "function",
			name: tool.name,
			description: tool.description,
			inputSchema: tool.parameters,
		}));
}

/** V3 renamed embedded tool-result media; other prompt parts are structurally compatible. */
export function sdkV2ToV3Prompt(
	prompt: LanguageModelV2Prompt,
): LanguageModelV3Prompt {
	const result = (
		part: LanguageModelV2ToolResultPart,
	): LanguageModelV3ToolResultPart => ({
		...part,
		output:
			part.output.type !== "content"
				? part.output
				: {
						type: "content",
						value: part.output.value.map((value) =>
							value.type === "media"
								? {
										type: "image-data",
										data: value.data,
										mediaType: value.mediaType,
									}
								: value,
						),
					},
	});
	return prompt.map((message) => {
		if (message.role === "system" || message.role === "user") return message;
		if (message.role === "tool")
			return { ...message, content: message.content.map(result) };
		return {
			...message,
			content: message.content.map((part) =>
				part.type === "tool-result" ? result(part) : part,
			),
		};
	});
}

/** SDK V4 tags files and unifies file content inside tool outputs. */
export function sdkV2ToV4Prompt(
	prompt: LanguageModelV2Prompt,
): LanguageModelV4Prompt {
	const result = (
		part: LanguageModelV2ToolResultPart,
	): LanguageModelV4ToolResultPart => ({
		...part,
		output:
			part.output.type !== "content"
				? part.output
				: {
						type: "content",
						value: part.output.value.map((value) =>
							value.type === "media"
								? {
										type: "file",
										data: { type: "data", data: value.data },
										mediaType: value.mediaType,
									}
								: value,
						),
					},
	});
	return prompt.map((message) => {
		if (message.role === "system") return message;
		if (message.role === "user")
			return {
				...message,
				content: message.content.map((part) =>
					part.type === "file"
						? {
								...part,
								data:
									part.data instanceof URL
										? { type: "url" as const, url: part.data }
										: { type: "data" as const, data: part.data },
							}
						: part,
				),
			};
		if (message.role === "tool")
			return { ...message, content: message.content.map(result) };
		return {
			...message,
			content: message.content.map((part) =>
				part.type === "tool-result"
					? result(part)
					: part.type === "file"
						? {
								...part,
								data:
									part.data instanceof URL
										? { type: "url" as const, url: part.data }
										: { type: "data" as const, data: part.data },
							}
						: part,
			),
		};
	});
}
