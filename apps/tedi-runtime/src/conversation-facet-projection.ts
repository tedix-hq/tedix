import { estimateInferenceTokens } from "./inference-guardrails";
import { recordRestrictedProviderCall } from "./turn-execution-restriction";
import type { TurnExecutionRestriction } from "@tedix/api-contract/schemas/turn-execution-restriction";
import { assistantMessageText } from "./facet-submission-result";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { classifyTediContextOverflow } from "./context-overflow";
import { createModels, type Api, type Model } from "@earendil-works/pi-ai";
import {
	governedPiCompactionCompletion,
	summarizeContextEntries,
} from "./pi-compaction";
import { createConversationTranscriptProjection } from "./conversation-facet-transcript";
import type { PiApplicationProjection, PiContext } from "./pi-types";
import { createTedixPiProvider, type TedixSdkModel } from "./pi-model";
import { piToSdkPrompt } from "./pi-prompt-conversion";
import { estimateSdkPromptTokens } from "./pi-usage";
import type { PiProviderAttempt } from "./pi-provider-accounting";
import {
	resolveFacetGeneration,
	supportsReasoningNone,
} from "./facet-generation-settings";
import { workflowImageUri } from "./workflow-image-handoff";
import { selectChatModelForTurn } from "./turn-model-selection";
import { payloadSize } from "./turn-heap-proxy";
import { type FacetTurnUsage, shapeStepTelemetry } from "./step-telemetry";
import {
	resolveFacetStepCeiling,
	accountingStepPolicy,
	reservedFinalStepConfig,
	finalReportIsToolFree,
} from "./facet-turn-stop";
import { turnTimeNotice } from "./turn-time-limit";
import { explicitPromptCacheConfig } from "./prompt-cache";
import type { ConversationFacet } from "./conversation-facet";

interface ConversationProviderReceipt {
	runId: string;
	ordinal: number;
	operationId?: string;
	providerAttempt: PiProviderAttempt;
	toolsOff: boolean;
	sessionKey: string | null;
	executionRestriction:
		| (TurnExecutionRestriction & {
				providerToolCount: number;
				facetToolCount: number;
				providerAttemptId: string;
		  })
		| null;
}

export const FALLBACK_SYSTEM =
	"You are a Tedix agent (a tedi). Answer the message directly and concisely.";
export const PI_MODEL: Model<Api> = {
	id: "selected",
	name: "Tedix governed selection",
	provider: "tedix",
	api: "tedix-ai-sdk",
	baseUrl: "",
	input: ["text", "image"],
	reasoning: true,
	contextWindow: 128000,
	maxTokens: 16000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
export const conversationProjection = {
	summarizeCompaction(
		this: ConversationFacet,
		messages: ReadonlyArray<{ role: "user" | "assistant"; content: string }>,
		context: PiContext,
	): Promise<string | null> {
		const completion = governedPiCompactionCompletion({
			model: PI_MODEL,
			accounting: this["accounting"],
			runId: () => this["requireRunId"](),
			assertReady: async () => {
				await this["assertFacetRuntimeDispatch"]();
				this["assertToolRegistryAvailable"]();
				context.abortSignal?.throwIfAborted();
				await (
					await this["parent"]()
				).assertChatTurnActive(this["requireRunId"]());
			},
			resolveSdkModel: (options) =>
				selectChatModelForTurn(
					{
						...this["env"],
						AZURE_CHAT_DEPLOYMENT:
							options.deployment ?? this["env"].AZURE_OBSERVER_DEPLOYMENT,
					},
					options.modelRef ? { modelRef: options.modelRef } : null,
					options.metadata,
					undefined,
					undefined,
					this["facetBeforeDispatch"](),
					undefined,
					undefined,
					this.state.modelCatalog,
				).model as TedixSdkModel,
		});
		return summarizeContextEntries(
			this["env"],
			messages,
			undefined,
			{ ...this.state.aigMetadata, source: "observer:session-compaction" },
			{
				modelRef: this.state.observerModelRef ?? undefined,
				deployment: this.state.observerDeployment ?? undefined,
			},
			(options) => completion({ ...options, signal: context.abortSignal }),
		);
	},

	projection(this: ConversationFacet): PiApplicationProjection {
		const models = createModels();
		models.setProvider(
			createTedixPiProvider<ConversationProviderReceipt>({
				retainProgressOnStreamDeadline: true,
				idleTimeoutMs: 60_000,
				beforeDispatch: async (call, receipt) => {
					const prefix = this.state.stableSystemPrefix;
					console.log({
						event: "tedi.context.request",
						runId: receipt?.runId ?? this.state.runId,
						stepNumber: receipt?.ordinal ?? null,
						providerAttemptId: receipt?.providerAttempt.attemptId ?? null,
						systemPrefixKey: this.state.promptCacheKey ?? null,
						systemPrefixBytes: prefix
							? new TextEncoder().encode(prefix).length
							: 0,
						estimatedSystemTokens: estimateSdkPromptTokens(
							call.prompt.filter((message) => message.role === "system"),
						),
						estimatedConversationTokens: estimateSdkPromptTokens(
							call.prompt.filter((message) => message.role !== "system"),
						),
						estimatedToolTokens: call.tools?.length
							? estimateInferenceTokens(call.tools)
							: 0,
						toolCount: call.tools?.length ?? 0,
					});
					if (!this.state.executionRestriction) return;
					if (
						!receipt ||
						receipt.runId !== this.state.runId ||
						receipt.providerAttempt.runId !== receipt.runId
					)
						throw new Error("Restricted provider receipt has stale ownership");
					await recordRestrictedProviderCall({
						storage: this["ctx"].storage,
						runId: receipt.runId,
						providerAttemptId: receipt.providerAttempt.attemptId,
						restriction: this.state.executionRestriction,
						facetToolCount: this.state.toolDescriptors.length,
						call,
					});
				},
				deadlineAt: () => {
					const budget = this.state.delegationBudget;
					return finalReportIsToolFree(this.state.finalReportStop)
						? (budget?.closing?.until ?? budget?.deadlineAt)
						: budget?.deadlineAt;
				},
				catalog: () => [this["selectedPiModel"]()],
				resolveModel: () => {
					this["selected"] = this["selectModelForTurn"]();
					this["setState"]({
						...this.state,
						selectedTurnModels: [
							...(this.state.selectedTurnModels ?? []),
							this["selected"].identity,
						],
					});
					return this["selected"].model as TedixSdkModel;
				},
				prepare: async (_model, context) => {
					const runId = this["requireRunId"]();
					if (
						(await this["checkDelegationBudget"]()) &&
						!this["toolBudgetFinalReport"]()
					)
						throw new Error(this.state.budgetStop!.reason);
					await this["assertFacetRuntimeDispatch"]();
					this["assertToolRegistryAvailable"]();
					if (
						this.state.recoveryBlockedRunId === runId &&
						!this.state.finalReportStop
					)
						throw new Error("Stopped Pi run cannot infer");
					await this["accounting"].begin(runId);
					await this["accounting"].reconcileEffects(runId);
					const augmentedMessages = await this["compactedModelMessages"](
						context.messages,
					);
					const selected = this["selected"];
					if (!selected) throw new Error("Pi dispatch has no selected model");
					const generation = resolveFacetGeneration(
						selected.identity,
						this.state.generation ?? {},
						{
							...(this.state.maxOutputTokens == null
								? {}
								: { maxOutputTokens: this.state.maxOutputTokens }),
							...(this.state.reasoning != null
								? { reasoningEffort: this.state.reasoning }
								: this.state.maxOutputTokens != null &&
									  supportsReasoningNone(
											selected.identity.model === "cloudflare/auto"
												? "cloudflare/auto"
												: `${selected.identity.provider}/${selected.identity.model}`,
											this.state.modelCatalog?.entries,
									  )
									? { reasoningEffort: "none" as const }
									: {}),
						},
						this.state.modelCatalog?.entries,
					);
					const translated = piToSdkPrompt(augmentedMessages);
					await this["imageBridge"]().expand(
						translated.prompt,
						(this.state.imageRefs ?? []).map(workflowImageUri),
					);
					const prompt = [...translated.prompt];
					// Only in this request: the transcript keeps what people and tools said.
					const timeNotice = turnTimeNotice(this.state.delegationBudget);
					if (timeNotice)
						prompt.push({
							role: "user",
							content: [{ type: "text", text: timeNotice }],
						});
					this["heapProxy"].promptChars = payloadSize(prompt).chars;
					const { ordinal, providerAttempt } = await this[
						"accounting"
					].prepareProviderAttempt(
						runId,
						{
							messages: prompt,
							estimatedTokens:
								estimateSdkPromptTokens(prompt) +
								(generation.turnConfig.maxOutputTokens ?? PI_MODEL.maxTokens),
						},
						this.state.finalReportStop
							? {}
							: accountingStepPolicy(
									resolveFacetStepCeiling(this.state.maxSteps),
								),
					);
					if (this.state.lastToolsOffAnswer)
						this["setState"]({ ...this.state, lastToolsOffAnswer: null });
					const cache = explicitPromptCacheConfig({
						provider: selected.identity.provider,
						model: selected.identity.model,
						system: this.state.system ?? FALLBACK_SYSTEM,
						stableSystemPrefix: this.state.stableSystemPrefix ?? null,
						cacheKey: this.state.promptCacheKey ?? null,
						surface: this.state.promptCacheSurface,
					});
					// Preserve Pi-owned system text around the parent-stamped cache boundary.
					if (cache) {
						const systemIndex = prompt.findIndex(
							(message) => message.role === "system",
						);
						if (systemIndex < 0)
							throw new Error(
								"Pi cache prompt lacks native system instructions",
							);
						const nativeSystem = prompt[systemIndex];
						if (
							!nativeSystem ||
							nativeSystem.role !== "system" ||
							typeof nativeSystem.content !== "string"
						)
							throw new Error("Invalid native Pi system prompt");
						const source = this.state.system ?? FALLBACK_SYSTEM;
						const offset = nativeSystem.content.indexOf(source);
						if (
							offset < 0 ||
							nativeSystem.content.indexOf(source, offset + source.length) >= 0
						)
							throw new Error("Pi cache prefix is not uniquely parent-owned");
						const before = nativeSystem.content.slice(0, offset),
							after = nativeSystem.content.slice(offset + source.length);
						prompt.splice(
							systemIndex,
							1,
							...(before ? [{ role: "system" as const, content: before }] : []),
							...cache.instructions.map((message) => ({
								role: "system" as const,
								content: message.content,
								...(message.providerOptions
									? {
											providerOptions: {
												azure: { promptCacheBreakpoint: { mode: "explicit" } },
											},
										}
									: {}),
							})),
							...(after ? [{ role: "system" as const, content: after }] : []),
						);
					}

					const final =
						this.state.executionRestriction ||
						finalReportIsToolFree(this.state.finalReportStop)
							? { toolChoice: "none" as const }
							: reservedFinalStepConfig(
									ordinal,
									resolveFacetStepCeiling(this.state.maxSteps),
								);
					const providerOptions = cache
						? {
								...generation.turnConfig.providerOptions,
								azure: {
									...generation.turnConfig.providerOptions?.azure,
									...cache.providerOptions.azure,
								},
							}
						: generation.turnConfig.providerOptions;
					return {
						model: selected.model as TedixSdkModel,
						prompt,
						callOptions: {
							maxOutputTokens: generation.turnConfig.maxOutputTokens,
							...(providerOptions ? { providerOptions } : {}),
							...(final
								? { toolChoice: { type: "none" as const }, tools: [] }
								: {}),
						},
						receipt: {
							runId,
							ordinal,
							operationId: this["facetReceiptOperation"](),
							providerAttempt,
							toolsOff: final?.toolChoice === "none",
							executionRestriction: this.state.executionRestriction
								? {
										...this.state.executionRestriction,
										providerToolCount: 0,
										facetToolCount: this.state.toolDescriptors.length,
										providerAttemptId: providerAttempt.attemptId,
									}
								: null,
							sessionKey: this.state.sessionKey,
						},
					};
				},
				settled: async (receipt, message, measurement) => {
					await this["checkDelegationBudget"]();
					// Pi consumes this same settled AssistantMessage after the canonical receipt.
					// Preserve provider detail while normalizing Tedix's broader Azure overflow
					// classifier to Pi's recognized native overflow marker, never retrying it as transient.
					if (
						message.stopReason === "error" &&
						classifyTediContextOverflow(message.errorMessage) ===
							"context_overflow"
					)
						message.errorMessage = `context_length_exceeded: ${message.errorMessage ?? "Provider context overflow"}`;
					// Pi settles an errored step as an empty assistant entry, so the
					// submission still completes; keep the provider text for the turn.
					this["setState"]({
						...this.state,
						lastModelError:
							message.stopReason === "error"
								? message.errorMessage || "model step ended with an error"
								: null,
						lastToolsOffAnswer: null,
					});
					if (!receipt) return;
					await this["assertFacetOriginalReceipt"](
						receipt.runId,
						receipt.operationId,
					);
					if (receipt.runId !== receipt.providerAttempt.runId)
						throw new Error(
							"Pi accounting receipt changed original run ownership",
						);
					const usage: FacetTurnUsage = measurement.usage ?? {
						inputTokens: null,
						outputTokens: null,
						totalTokens: null,
					};
					await this["accounting"].recordProviderUsage(
						usage,
						message.content
							.filter((part) => part.type === "toolCall")
							.map((call) => call.id),
						receipt.providerAttempt,
					);
					if (measurement.dispatched)
						console.log({
							event: "tedi.context.usage",
							runId: receipt.runId,
							stepNumber: receipt.ordinal,
							providerAttemptId: receipt.providerAttempt.attemptId,
							inputTokens: measurement.usage?.inputTokens ?? null,
							cacheReadTokens: measurement.cacheReadTokens ?? null,
						});
					const settledText = assistantMessageText(
						message.content.filter((part) => part.type === "text"),
					);
					// A long turn can also finish by itself just as its time runs out.
					if (
						(receipt.toolsOff || this.state.delegationBudget?.closing) &&
						message.stopReason === "stop" &&
						settledText.trim() &&
						!message.content.some((part) => part.type === "toolCall")
					)
						this["setState"]({
							...this.state,
							lastToolsOffAnswer: {
								runId: receipt.runId,
								textSha256: await sha256Hex(settledText),
							},
						});
					try {
						await (
							await this["parent"]()
						).recordFacetModelStep({
							runId: receipt.runId,
							sessionKey: receipt.sessionKey ?? "",
							payload: {
								...shapeStepTelemetry({
									heapProxy: this["heapProxy"].snapshot(),
									// Pi only sees the stable `tedix/selected` catalog entry; the
									// turn's actual choice is the resolved selection.
									model: this["selected"]
										? {
												provider: this["selected"].identity.provider,
												modelId:
													message.responseModel ??
													this["selected"].identity.model,
											}
										: {
												provider: message.provider,
												modelId: message.responseModel ?? message.model,
											},
									providerMetadata: measurement.providerMetadata,
									stepNumber: receipt.ordinal,
									finishReason: message.stopReason,
									text: message.content
										.filter((part) => part.type === "text")
										.map((part) => part.text)
										.join(""),
									usage: measurement.usage
										? {
												inputTokens: usage.inputTokens,
												outputTokens: usage.outputTokens,
												totalTokens: usage.totalTokens,
												inputTokenDetails: {
													cacheReadTokens: measurement.cacheReadTokens,
													cacheWriteTokens: message.usage.cacheWrite,
												},
												...(typeof message.usage.reasoning === "number"
													? {
															outputTokenDetails: {
																reasoningTokens: message.usage.reasoning,
															},
														}
													: {}),
											}
										: undefined,
									toolCalls: message.content
										.filter((part) => part.type === "toolCall")
										.map((part) => ({ toolName: part.name })),
									toolResults: [],
								}),
								...(receipt.executionRestriction
									? { executionRestriction: receipt.executionRestriction }
									: {}),
							},
						});
					} catch (error) {
						console.error("[tedi.pi.model-telemetry]", {
							exception: exceptionTopology(error),
						});
					}
				},
			}),
		);
		return {
			models: () => models,
			...createConversationTranscriptProjection(this),
		};
	},
};
