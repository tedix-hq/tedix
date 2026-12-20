import { repairToolCallInput } from "./repair-tool-call";
import { repairJsonUnicode } from "@tedix/chat-transport/repair-json-unicode";
import { meetsStrictSchemaRules } from "@tedix/workers-ai/model-capabilities";
import type {
	LanguageModelV2,
	LanguageModelV3,
	LanguageModelV4,
	LanguageModelV2CallOptions,
	LanguageModelV2Prompt,
	LanguageModelV2StreamPart,
	LanguageModelV3StreamPart,
	LanguageModelV4StreamPart,
	SharedV3ProviderMetadata,
} from "@ai-sdk/provider";
import type {
	Api,
	Model,
	Provider,
	TranscriptContext,
	SimpleStreamOptions,
	StreamOptions,
	AssistantMessage,
	JsonObject,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	encodeSdkProviderOptions,
	mergeSdkProviderOptions,
	normalizeClaude55Call,
	piToSdkPrompt,
	piToSdkTools,
	requestCapabilities,
	sdkV2ToV3Prompt,
	sdkV2ToV4Prompt,
} from "./pi-prompt-conversion";
import { emptyUsage, sdkToPiUsage, type MeasuredUsage } from "./pi-usage";
import { ModelStreamDeadlineError } from "@tedix/workers-ai/stream-deadlines";

export type TedixSdkModel = LanguageModelV2 | LanguageModelV3 | LanguageModelV4;

export type TedixPiDispatch<R> = {
	model?: TedixSdkModel;
	prompt?: LanguageModelV2Prompt;
	callOptions?: Omit<LanguageModelV2CallOptions, "prompt" | "abortSignal">;
	receipt?: R;
};
export type TedixPiProviderOptions<R> = {
	/** Conversational turns can keep partial progress. Compaction requires a complete response. */
	retainProgressOnStreamDeadline?: boolean;
	/** Absolute, durable work-order deadline, also bounds an active provider stream. */
	deadlineAt?: () => number | undefined;
	/** Maximum provider idle time between headers/stream parts; defaults to120s. */
	idleTimeoutMs?: number;
	catalog(): readonly Model<Api>[];
	resolveModel(model: Model<Api>): TedixSdkModel | Promise<TedixSdkModel>;
	/** Called once immediately before every real doStream, including recovery/retries. */
	prepare?(
		model: Model<Api>,
		context: TranscriptContext,
		options: SimpleStreamOptions,
	): Promise<TedixPiDispatch<R>>;
	/** Awaited at the final SDK input boundary; a rejection prevents inference. */
	beforeDispatch?(
		call: LanguageModelV2CallOptions,
		receipt: R | undefined,
	): Promise<void>;
	/** Called once after dispatch, also on cancellation/error; must persist an idempotent usage receipt. */
	settled?(
		receipt: R | undefined,
		message: AssistantMessage,
		measurement: {
			usage: MeasuredUsage | undefined;
			cacheReadTokens?: number;
			dispatched: boolean;
			/** The finish part's provider metadata (e.g. Auto Router routing receipts); never persisted on the message. */
			providerMetadata?: SharedV3ProviderMetadata;
		},
	): Promise<void>;
};

function parseArguments(value: string, toolName: string): JsonObject {
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		parsed = repairToolCallInput(toolName, value);
	}
	if (typeof parsed === "string")
		parsed = repairToolCallInput(toolName, parsed);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		throw new Error("Tool input must be a JSON object");
	return parsed as JsonObject;
}

export function createTedixPiProvider<R>(
	config: TedixPiProviderOptions<R>,
): Provider {
	const idleTimeoutMs = config.idleTimeoutMs ?? 120_000;
	if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0)
		throw new Error("Pi provider idle timeout must be positive and finite");
	const dispatch = (
		model: Model<Api>,
		context: TranscriptContext,
		options: SimpleStreamOptions = {},
	) => {
		const events = createAssistantMessageEventStream();
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: Date.now(),
			usage: emptyUsage(),
			stopReason: "pending",
		};
		void (async () => {
			const sdkAbort = new AbortController();
			const forwardAbort = () => sdkAbort.abort(options.signal?.reason);
			options.signal?.addEventListener("abort", forwardAbort, { once: true });
			if (options.signal?.aborted) forwardAbort();
			let idleTimer: ReturnType<typeof setTimeout> | undefined;
			let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
			const deadlineAt = config.deadlineAt?.();
			if (deadlineAt !== undefined) {
				const expired = () =>
					sdkAbort.abort(new Error("delegated wall-clock deadline reached"));
				if (deadlineAt <= Date.now()) expired();
				else deadlineTimer = setTimeout(expired, deadlineAt - Date.now());
			}
			const armIdle = () => {
				if (idleTimer !== undefined) clearTimeout(idleTimer);
				idleTimer = setTimeout(
					() =>
						sdkAbort.abort(
							new Error(
								`Provider stream idle timeout after ${idleTimeoutMs}ms`,
							),
						),
					idleTimeoutMs,
				);
			};
			const bounded = async <T>(pending: Promise<T>): Promise<T> => {
				let rejectAbort: () => void = () => {};
				const abort = new Promise<never>((_resolve, reject) => {
					rejectAbort = () => reject(sdkAbort.signal.reason);
					sdkAbort.signal.addEventListener("abort", rejectAbort, {
						once: true,
					});
					if (sdkAbort.signal.aborted) rejectAbort();
				});
				try {
					return await Promise.race([pending, abort]);
				} finally {
					sdkAbort.signal.removeEventListener("abort", rejectAbort);
				}
			};
			let receipt: R | undefined;
			let dispatched = false;
			let reserved = false;
			let reader:
				| ReadableStreamDefaultReader<
						| LanguageModelV2StreamPart
						| LanguageModelV3StreamPart
						| LanguageModelV4StreamPart
				  >
				| undefined;
			const blocks = new Map<string, number>();
			let finish = false;
			let measuredUsage: MeasuredUsage | undefined;
			let cacheReadTokens: number | null = null;
			let providerMetadata: SharedV3ProviderMetadata | undefined;
			let failure: unknown;
			try {
				options.signal?.throwIfAborted();
				const selected = await config.resolveModel(model);
				const prepared =
					(await config.prepare?.(model, context, options)) ?? {};
				receipt = prepared.receipt;
				reserved = config.prepare !== undefined;
				const actual = prepared.model ?? selected;
				// Workers AI can reuse provider or synthesized call IDs across responses.
				// Pi receipts and effect journals require identities unique across rounds.
				const toolCallPrefix =
					actual.provider === "workers-ai" ||
					actual.provider === "cloudflare-auto"
						? `call_${crypto.randomUUID()}`
						: null;
				// A prepared prompt replaces the transcript; translating it as well
				// would copy every message and decode every image a second time.
				let call: LanguageModelV2CallOptions = {
					prompt: prepared.prompt ?? piToSdkPrompt(context.messages).prompt,
					tools: piToSdkTools(context.messages),
					maxOutputTokens: options.maxTokens,
					temperature: options.temperature,
					toolChoice:
						options.toolChoice === undefined
							? undefined
							: { type: options.toolChoice },
					...prepared.callOptions,
					abortSignal: sdkAbort.signal,
				};
				call.prompt = call.prompt.map((message) =>
					message.role === "assistant"
						? {
								...message,
								content: message.content.map((part) =>
									part.type === "tool-call"
										? { ...part, input: repairJsonUnicode(part.input) }
										: part,
								),
							}
						: message,
				);
				call = normalizeClaude55Call(actual, call);
				options.signal?.throwIfAborted();
				sdkAbort.signal.throwIfAborted();
				await config.beforeDispatch?.(call, receipt);
				options.signal?.throwIfAborted();
				sdkAbort.signal.throwIfAborted();
				dispatched = true;
				armIdle();
				const strictTools = requestCapabilities(actual)?.strictTools === true;
				const pendingResponse = (async () =>
					actual.specificationVersion === "v4"
						? await actual.doStream({
								...call,
								prompt: sdkV2ToV4Prompt(call.prompt),
								tools: call.tools?.map((tool) => {
									if (tool.type !== "function")
										throw new Error(
											"Provider-defined tools require a governed adapter",
										);
									return {
										...tool,
										...(strictTools && meetsStrictSchemaRules(tool.inputSchema)
											? { strict: true }
											: {}),
									};
								}),
							})
						: actual.specificationVersion === "v3"
							? await actual.doStream({
									...call,
									prompt: sdkV2ToV3Prompt(call.prompt),
									tools: call.tools?.map((tool) => {
										if (tool.type !== "function")
											throw new Error(
												"Provider-defined tools require a governed adapter",
											);
										return {
											...tool,
											...(strictTools &&
											meetsStrictSchemaRules(tool.inputSchema)
												? { strict: true }
												: {}),
										};
									}),
								})
							: await actual.doStream(call))();
				void pendingResponse.then(
					(response) => {
						if (sdkAbort.signal.aborted)
							void response.stream
								.cancel(sdkAbort.signal.reason)
								.catch(() => {});
					},
					() => {},
				);
				const response = await bounded(pendingResponse);
				armIdle();
				reader = response.stream.getReader();
				const abortReader = () => {
					void reader?.cancel(sdkAbort.signal.reason).catch(() => {});
				};
				sdkAbort.signal.addEventListener("abort", abortReader, { once: true });
				events.push({ type: "start", partial: message });
				try {
					while (true) {
						const next = await bounded(reader.read());
						sdkAbort.signal.throwIfAborted();
						armIdle();
						if (next.done) break;
						const part = next.value;
						switch (part.type) {
							case "text-start":
							case "reasoning-start": {
								const index = message.content.length;
								blocks.set(part.id, index);
								message.content.push(
									part.type === "text-start"
										? {
												type: "text",
												text: "",
												textSignature: encodeSdkProviderOptions(
													part.providerMetadata,
												),
											}
										: {
												type: "thinking",
												thinking: "",
												thinkingSignature: encodeSdkProviderOptions(
													part.providerMetadata,
												),
											},
								);
								events.push({
									type:
										part.type === "text-start"
											? "text_start"
											: "thinking_start",
									contentIndex: index,
									partial: message,
								});
								break;
							}
							case "text-delta":
							case "reasoning-delta": {
								const index = blocks.get(part.id);
								if (index === undefined)
									throw new Error(`Delta without start: ${part.id}`);
								const block = message.content[index];
								if (part.type === "text-delta" && block?.type === "text") {
									block.text += part.delta;
									block.textSignature = mergeSdkProviderOptions(
										block.textSignature,
										part.providerMetadata,
									);
									events.push({
										type: "text_delta",
										contentIndex: index,
										delta: part.delta,
										partial: message,
									});
								} else if (
									part.type === "reasoning-delta" &&
									block?.type === "thinking"
								) {
									block.thinking += part.delta;
									block.thinkingSignature = mergeSdkProviderOptions(
										block.thinkingSignature,
										part.providerMetadata,
									);
									events.push({
										type: "thinking_delta",
										contentIndex: index,
										delta: part.delta,
										partial: message,
									});
								} else throw new Error(`Mismatched content block: ${part.id}`);
								break;
							}
							case "text-end":
							case "reasoning-end": {
								const index = blocks.get(part.id);
								if (index === undefined)
									throw new Error(`End without start: ${part.id}`);
								const block = message.content[index];
								if (block?.type === "text")
									block.textSignature = mergeSdkProviderOptions(
										block.textSignature,
										part.providerMetadata,
									);
								if (block?.type === "thinking")
									block.thinkingSignature = mergeSdkProviderOptions(
										block.thinkingSignature,
										part.providerMetadata,
									);
								if (block?.type === "text")
									events.push({
										type: "text_end",
										contentIndex: index,
										content: block.text,
										partial: message,
									});
								else if (block?.type === "thinking")
									events.push({
										type: "thinking_end",
										contentIndex: index,
										content: block.thinking,
										partial: message,
									});
								break;
							}
							case "tool-input-start": {
								if (part.providerExecuted)
									throw new Error(
										"Provider-executed tools require a governed adapter",
									);
								const index = message.content.length;
								blocks.set(part.id, index);
								message.content.push({
									type: "toolCall",
									id: toolCallPrefix ? `${toolCallPrefix}_${index}` : part.id,
									name: part.toolName,
									arguments: {},
									thoughtSignature: encodeSdkProviderOptions(
										part.providerMetadata,
									),
								});
								events.push({
									type: "toolcall_start",
									contentIndex: index,
									partial: message,
								});
								break;
							}
							case "tool-input-delta": {
								const index = blocks.get(part.id);
								if (index === undefined)
									throw new Error(`Tool delta without start: ${part.id}`);
								events.push({
									type: "toolcall_delta",
									contentIndex: index,
									delta: part.delta,
									partial: message,
								});
								break;
							}
							case "tool-call": {
								if (part.providerExecuted)
									throw new Error(
										"Provider-executed tools require a governed adapter",
									);
								let index = blocks.get(part.toolCallId);
								if (index === undefined) {
									index = message.content.length;
									blocks.set(part.toolCallId, index);
									message.content.push({
										type: "toolCall",
										id: toolCallPrefix
											? `${toolCallPrefix}_${index}`
											: part.toolCallId,
										name: part.toolName,
										arguments: {},
										thoughtSignature: encodeSdkProviderOptions(
											part.providerMetadata,
										),
									});
									events.push({
										type: "toolcall_start",
										contentIndex: index,
										partial: message,
									});
								}
								const block = message.content[index];
								if (block?.type !== "toolCall")
									throw new Error("Tool call points to a non-tool block");
								block.arguments = parseArguments(part.input, block.name);
								block.thoughtSignature = mergeSdkProviderOptions(
									block.thoughtSignature,
									part.providerMetadata,
								);
								events.push({
									type: "toolcall_end",
									contentIndex: index,
									toolCall: block,
									partial: message,
								});
								break;
							}
							case "response-metadata":
								if (part.id !== undefined) message.responseId = part.id;
								if (part.modelId !== undefined)
									message.responseModel = part.modelId;
								break;
							case "finish": {
								providerMetadata = part.providerMetadata;
								const usage = sdkToPiUsage(part.usage, model);
								message.usage = usage.piUsage;
								measuredUsage = usage.measuredUsage;
								cacheReadTokens = usage.cacheReadTokens;
								const reason =
									typeof part.finishReason === "string"
										? part.finishReason
										: part.finishReason.unified;
								message.rawStopReason =
									typeof part.finishReason === "string"
										? part.finishReason
										: (part.finishReason.raw ?? reason);
								message.stopReason =
									reason === "tool-calls"
										? "toolUse"
										: reason === "length"
											? "length"
											: reason === "stop"
												? "stop"
												: "error";
								finish = true;
								break;
							}
							case "error":
								failure = part.error;
								break;
							case "tool-result":
							case "tool-approval-request":
							case "file":
							case "reasoning-file":
							case "custom":
								throw new Error(
									`Unsupported governed model output: ${part.type}`,
								);
							case "stream-start":
							case "tool-input-end":
							case "source":
							case "raw":
								break;
						}
					}
				} finally {
					sdkAbort.signal.removeEventListener("abort", abortReader);
				}
				if (failure !== undefined) throw failure;
				if (!finish)
					throw new Error("Model stream ended without a finish receipt");
				if (message.stopReason === "error")
					throw new Error(`Model stopped: ${message.rawStopReason}`);
			} catch (error) {
				if (
					config.retainProgressOnStreamDeadline &&
					dispatched &&
					!sdkAbort.signal.aborted &&
					error instanceof ModelStreamDeadlineError &&
					error.phase === "total" &&
					(message.content.some(
						(part) => part.type === "text" && part.text.trim(),
					) ||
						context.messages
							.slice(
								context.messages.findLastIndex(
									(entry) => entry.role === "user",
								) + 1,
							)
							.some((entry) => entry.role === "toolResult"))
				) {
					// Only finished model rounds can authorize tools. The preceding
					// rounds' tool results are already in the transcript.
					message.content = message.content.flatMap((part) =>
						part.type === "text"
							? [{ type: "text" as const, text: part.text }]
							: [],
					);
					message.content.push({
						type: "text",
						text: "\n\nPartial result: the model reached its time limit. Any results from finished tool calls are retained.",
					});
					message.rawStopReason = "stream_deadline_total";
					message.stopReason = "length";
				} else {
					message.stopReason = options.signal?.aborted ? "aborted" : "error";
					message.errorMessage =
						error instanceof Error ? error.message : String(error);
				}
			} finally {
				if (idleTimer !== undefined) clearTimeout(idleTimer);
				if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
				options.signal?.removeEventListener("abort", forwardAbort);
				if (reader) {
					try {
						void reader.cancel(sdkAbort.signal.reason).catch(() => {});
					} catch {}
					reader.releaseLock();
				}
				if (dispatched || reserved) {
					try {
						await config.settled?.(receipt, message, {
							usage: measuredUsage,
							...(cacheReadTokens === null ? {} : { cacheReadTokens }),
							dispatched,
							...(providerMetadata ? { providerMetadata } : {}),
						});
					} catch (error) {
						message.stopReason = "error";
						message.errorMessage = `Usage settlement failed: ${error instanceof Error ? error.message : String(error)}`;
					}
				}
				if (
					message.stopReason === "aborted" ||
					message.stopReason === "error" ||
					message.stopReason === "pending"
				) {
					events.push({
						type: "error",
						reason: message.stopReason === "aborted" ? "aborted" : "error",
						error: message,
					});
				} else
					events.push({ type: "done", reason: message.stopReason, message });
				events.end();
			}
		})();
		return events;
	};
	return {
		id: "tedix",
		name: "Tedix governed inference",
		getModels: config.catalog,
		auth: {
			apiKey: {
				name: "Tedix runtime binding",
				resolve: async () => ({ auth: {}, source: "Tedix runtime binding" }),
			},
		},
		stream: (model, context, options?: StreamOptions) =>
			dispatch(model, context, options),
		streamSimple: dispatch,
	};
}
