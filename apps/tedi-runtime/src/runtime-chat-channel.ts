import { coreQueryDb } from "@tedix/db/core-store/scope";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { deriveIdempotencyKey } from "@tedix/tedi-session/session-turns";
import type { ToolSet } from "ai";
import type { NativeAcpTurnInput } from "./acp-connection";
import { billingPolicyDeniedWorkflowResult } from "./billing-policy-denial";
import { adaptiveLearningModeForTurn } from "./adaptive-learning";
import { preparedTedixMcpAITools } from "./prepared-mcp-ai-tools";
import type { RecentTurn } from "./bridge-turn-input";
import { finalizeSuccessfulChatStream } from "./chat-stream-finalization";
import { createChatStreamFrames } from "./chat-stream-frames";
import { resolveChatContext } from "./chat-stream-input";
import { computerWorkspaceScope } from "./computer-workspace-scope";
import { coreMemoryPromptBlock } from "./core-memory-prompt";
import { recordBudgetPause } from "./cron-budget-control";
import type { FacetBudgetStopReason } from "./facet-turn-stop";
import { chatStreamErrorResponse, openChatStream } from "./runtime-chat-sse";
import type { RuntimeChannelsHost } from "./runtime-channels-host";
import type { ActiveTurnBinding } from "./runtime-state";
import { embeddedToolFitGuidance } from "./embedded-tool-fit";
import { refuseOverEmbeddedTurnQuota } from "./embedded-turn-quota";
import { buildRunId, isEphemeralSession } from "./ledger-turn-identity";
import { createPageToolSet, PAGE_TOOLS_SYSTEM_NOTE } from "./page-tool-broker";
import { cacheOrderedSystemPrompt } from "./prompt-cache";
import { CODE_MODE_BATCHING_NOTE } from "./facet-turn-context";
import { logTediFacetBillingBudgetStop } from "./facet-budget-log";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import { WORKSPACE_TOOLS_NOTE } from "./runtime-tool-guidance";
import { type FacetTurnUsage } from "./step-telemetry";
import { memoryNotesOnly, tediMemoryTools } from "./tedi-memory-tools";
import {
	selectTrustedTurnTools,
	trustedTurnMemoryEffects,
	untrustedTurnSystemAddendum,
	untrustedTurnToolAllowlist,
} from "./turn-trust";
import { createWebSearchAiTools } from "./web-search-tool";
import { createPoppyAgentAiTools } from "./poppy-agent-tools";
import { tediLogRef } from "./turn-trigger";

export async function streamChatTurn(
	this: RuntimeChannelsHost,
	input: NativeAcpTurnInput,
	serviceOperationId?: string,
): Promise<Response> {
	await this.ensureIdentity();
	// Per-visitor / per-origin hourly ceiling for embedded sessions, decided
	// before admission so a refused turn is never accepted or counted.
	const quotaRefusal = await refuseOverEmbeddedTurnQuota(
		this.ctx.storage,
		input,
		this.state.tediId,
	);
	if (quotaRefusal) return quotaRefusal;
	const sessionKey = input.sessionKey;
	const streamOrigin = input.origin ?? "chat";
	const sseRunId = buildRunId(
		this.state.tediId,
		input.clientRequestId,
		streamOrigin,
	);
	await this.acceptRuntimeTurn(
		sseRunId,
		sessionKey,
		input,
		serviceOperationId === input.clientRequestId &&
			serviceOperationId !== undefined,
	);

	// Transcribe audio / surface files BEFORE the stream opens — a voice-only
	// note arrives with empty text and the transcript becomes the turn content.
	// (Shared `@tedix/voice/stt`; routes through the AI Gateway when configured.)
	// Vision-capable image attachments become model image parts (FAIL-SOFT).
	const resolvedTurn = await this.resolveAttachmentTurn(
		input.text.trim(),
		input.attachments,
		{ runId: sseRunId, sessionKey, actingUserId: input.actingUserId },
	);
	const userMessage = resolvedTurn.content.trim();
	const turnImages = resolvedTurn.images;
	const learningMode =
		input.learningMode ??
		adaptiveLearningModeForTurn({ userText: userMessage });
	if (!userMessage) return chatStreamErrorResponse("text is required");

	const userTurn: RecentTurn = {
		role: "user",
		content: userMessage,
		...(input.attachments?.length ? { attachments: input.attachments } : {}),
		sessionKey,
		ts: Date.now(),
	};
	await this.sessionHarness.appendTurn(
		sessionKey,
		userTurn,
		deriveIdempotencyKey(sseRunId, "user"),
	);
	const runTurn = async (): Promise<void> => {
		let finalized = false;
		const frames = createChatStreamFrames(this.chatStreamHub, sseRunId);
		try {
			this.chatStreamHub.emit(sseRunId, {
				kind: "phase",
				phase: "preparing_context",
			});
			let result: {
				text: string;
				usage?: FacetTurnUsage;
				stopReason?: FacetBudgetStopReason;
			};
			{
				const [mcpRuntime, platform] = await Promise.all([
					this.getMcpRuntime(),
					this.getPlatformClient(),
				]);
				let turnBinding: ActiveTurnBinding | null = null;
				if (mcpRuntime && platform) {
					const conversationId = buildTediConversationId({
						tediRef: this.state.slug || this.state.tediId,
						sessionKey,
					});
					turnBinding = {
						platform,
						conversationId,
						runId: sseRunId,
						traceId: sseRunId,
						toolArgumentConstraints: input.toolArgumentConstraints,
						toolNamespacePrefix: input.toolNamespacePrefix,
						toolAllowedCallables: input.toolAllowedCallables,
						embeddedSessionToken: input.embeddedSessionToken,
					};
					mcpRuntime.bindTurn(turnBinding);
					platform.setEpisodeTrace(sseRunId);
				}
				const contextPolicy = resolveChatContext(input, sseRunId);
				const [mcpTools, embeddedFit] = await Promise.all([
					mcpRuntime
						? preparedTedixMcpAITools(mcpRuntime, turnBinding)
						: Promise.resolve({}),
					input.toolArgumentConstraints &&
					turnBinding &&
					input.toolAllowedCallables?.length
						? embeddedToolFitGuidance({
								turnText: userMessage,
								readCallables: input.toolAllowedCallables,
								runId: sseRunId,
								rank: (request) => turnBinding.platform.rankDiscovery(request),
							})
						: Promise.resolve(""),
				]);
				const computerScope = computerWorkspaceScope({ sessionKey });
				const trust = input.trust ?? "trusted";
				const trustChannel = input.trustChannel ?? "mcp";
				const fullTools: ToolSet = input.toolArgumentConstraints
					? mcpTools
					: {
							...this.workspaceAiTools(computerScope, turnBinding),
							...mcpTools,
							...this.browserAiTools(computerScope, turnBinding),
							...this.skillReadTool(turnBinding),
							...this.durableCodemodeAiTools(computerScope, turnBinding),
							...this.cronAiTool(sessionKey),
							...this.workstationAiTool(computerScope, turnBinding),
							...this.objectStoreAiTools(turnBinding),
							...this.r2SqlAiTool(),
							...tediMemoryTools({
								tediId: this.state.tediId,
								sessionKey,
								getPlatform: () => this.getPlatformClient(),
								notesOnly: memoryNotesOnly(input),
							}),
							...createWebSearchAiTools({
								ai: this.env.AI,
								organizationWebSearch: this.state.organizationWebSearch,
								toolPolicy: this.state.toolPolicy,
								runId: turnBinding?.runId,
								getPlatform: () => this.getPlatformClient(),
							}),
							...createPoppyAgentAiTools({
								enabled: this.state.poppyAgentEnabled,
								db: coreQueryDb(this.env),
								masterKey: this.env.SECRETS_MASTER_KEY,
								apiBaseUrl: this.env.API_URL,
								tediId: this.state.tediId,
								slug: this.state.slug,
							}),
						};
				// The host page's own tools for this widget turn only: relayed to
				// the browser, never run here (`page-tool-broker.ts`).
				const pageTools =
					trustChannel === "widget" && input.pageTools?.length
						? createPageToolSet({
								descriptors: input.pageTools,
								reservedNames: new Set(Object.keys(fullTools)),
								broker: this.pageToolBroker,
								runId: sseRunId,
								emit: (event) => this.chatStreamHub.emit(sseRunId, event),
							})
						: {};
				const offersPageTools = Object.keys(pageTools).length > 0;
				// An unverified author keeps only the channel's read-only allowlist
				// on top of the fenced (embedded) or full surface, plus the page's
				// own relayed tools when the widget offered them.
				const tools: ToolSet = selectTrustedTurnTools({
					trust,
					allowlist: untrustedTurnToolAllowlist(trustChannel),
					full: fullTools,
					extra: pageTools,
				});
				// The embedded assistant answers for a host page; it does not
				// carry the tedi's own memory.
				const [addenda, coreMemory] = await Promise.all([
					contextPolicy.cognitiveAddenda
						? this.cognitiveAddenda(sessionKey, userMessage, turnBinding)
						: "",
					contextPolicy.cognitiveAddenda && !input.toolArgumentConstraints
						? coreMemoryPromptBlock({
								trust,
								sessionKey,
								tediId: this.state.tediId,
								getPlatform: () => this.getPlatformClient(),
							})
						: "",
				]);
				const toolsNote = input.toolArgumentConstraints
					? ""
					: WORKSPACE_TOOLS_NOTE;
				// Turn-invariant blocks first; see cacheOrderedSystemPrompt.
				const system = cacheOrderedSystemPrompt(
					[
						this.state.systemPrompt,
						(contextPolicy.compactInstructions
							? mcpRuntime?.getUtilitySystemInstructions()
							: mcpRuntime?.getSystemInstructions()) ?? "",
						toolsNote,
						CODE_MODE_BATCHING_NOTE,
						trust === "untrusted"
							? untrustedTurnSystemAddendum(trustChannel)
							: "",
					],
					// Per turn: a page offers tools only while it is on screen.
					[
						coreMemory,
						addenda,
						embeddedFit ?? "",
						offersPageTools ? PAGE_TOOLS_SYSTEM_NOTE : "",
					],
				);
				if (turnBinding) this.activeTurnBinding = turnBinding;
				try {
					frames.start();
					const facetTurn = await this.streamConversationFacetTurn({
						durableSubmissionId: input.durableSubmissionId ?? sseRunId,
						messengerMetadata: input.messengerMetadata,
						originalUiMessage: input.originalUiMessage,
						regenerationOf: input.regenerationOf,
						...(turnImages.length > 0 ? { images: turnImages } : {}),
						maxSteps: this.effectiveStepCeiling(),
						onDelta: frames.onDelta,
						onChunk: frames.onChunk,
						runId: sseRunId,
						sessionKey,
						system,
						tools,
						userText: userMessage,
						userTs: userTurn.ts,
						modelRefOverride: input.modelRefOverride,
						...(input.reasoningEffortOverride
							? { reasoningEffortOverride: input.reasoningEffortOverride }
							: {}),
						maxOutputTokensOverride: contextPolicy.maxOutputTokens,
						embeddedAttribution: input.embeddedAttribution,
					});
					if (facetTurn.turnError) {
						throw new Error(facetTurn.turnError);
					}
					result = {
						text: facetTurn.assistantText,
						...(facetTurn.usage ? { usage: facetTurn.usage } : {}),
						...(facetTurn.stopReason
							? { stopReason: facetTurn.stopReason }
							: {}),
					};
				} finally {
					try {
						mcpRuntime?.clearTurn();
					} catch {}
					if (this.activeTurnBinding === turnBinding) {
						this.clearActiveTurn();
					}
					this.pageToolBroker.cancelRun(sseRunId);
				}
			}
			const assistantTurn: RecentTurn = {
				role: "assistant",
				content: result.text,
				sessionKey,
				ts: Date.now(),
			};
			this.chatStreamHub.emit(sseRunId, {
				kind: "phase",
				phase: "finalizing",
			});
			if (serviceOperationId) {
				await this.onLedgerMirror({
					sessionKey,
					user: userTurn,
					assistant: assistantTurn,
					runId: sseRunId,
					origin: streamOrigin,
					...(result.usage ? { facetUsage: result.usage } : {}),
					...(result.stopReason ? { stopReason: result.stopReason } : {}),
				});
				if (
					this.runtimeAdmission() &&
					!(await this.ctx.storage.get(
						`runtime-admission-settlement:${sseRunId}`,
					))
				)
					throw new Error("Original Telegram answer settlement is incomplete");
			}
			await finalizeSuccessfulChatStream({
				hub: this.chatStreamHub,
				runId: sseRunId,
				text: result.text,
				sessionKey,
				ts: assistantTurn.ts,
				appendTurn: () =>
					this.sessionHarness.appendTurn(
						sessionKey,
						assistantTurn,
						deriveIdempotencyKey(sseRunId, "assistant"),
					),
			});
			finalized = true;
			await this.dispatchTurnMemoryEffects({
				user: userTurn,
				assistant: assistantTurn,
				runId: sseRunId,
				origin: streamOrigin,
				sessionKey,
				learningMode:
					learningMode === "disabled"
						? "disabled"
						: adaptiveLearningModeForTurn({
								userText: userTurn.content,
								assistantText: assistantTurn.content,
							}),
				...trustedTurnMemoryEffects(input.trust ?? "trusted"),
			});
			if (!serviceOperationId)
				await this.queue(
					"onLedgerMirror",
					{
						sessionKey,
						user: userTurn,
						assistant: assistantTurn,
						runId: sseRunId,
						origin: streamOrigin,
						...(result.usage ? { facetUsage: result.usage } : {}),
						...(result.stopReason ? { stopReason: result.stopReason } : {}),
					},
					{ retry: { maxAttempts: 5 } },
				).catch((e) => {
					logTediRuntimeFailure(
						"tedi.runtime.stream_ledger_mirror_queue_failed",
						e,
					);
				});
			await this.enqueueCompaction(sessionKey);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (finalized) {
				logTediRuntimeFailure(
					"tedi.runtime.stream_postdone_effects_failed",
					err,
					"error",
				);
				return;
			}
			const billingDenied = billingPolicyDeniedWorkflowResult(err);
			if (billingDenied) {
				logTediFacetBillingBudgetStop("sse", billingDenied.billingCode, {
					trigger: "person",
					tediRef: tediLogRef(this.state.tediId),
				});
				recordBudgetPause(this.ctx.storage.kv, err, Date.now());
			}
			// Keep the failure observable without logging session or provider text.
			logTediRuntimeFailure("tedi.runtime.stream_turn_failed", err, "error");
			if (!isEphemeralSession(sessionKey)) {
				await this.emitFailureTraceBundle({
					runId: sseRunId,
					conversationId: buildTediConversationId({
						tediRef: this.state.slug || this.state.tediId,
						sessionKey,
					}),
					sessionKey,
					startedAt: new Date(userTurn.ts).toISOString(),
					userText: userTurn.content,
					partialTextLength: frames.partialTextLength,
					reason: "native_pi_terminal_failure",
				});
				await this.mirrorFailedTurn({
					sessionKey,
					runId: sseRunId,
					user: userTurn,
					error: msg,
				});
			}
			this.chatStreamHub.emit(sseRunId, {
				kind: "error",
				message: billingDenied?.text ?? msg,
			});
			this.chatStreamHub.closeRun(sseRunId);
		}
	};

	return openChatStream.call(this, sseRunId, runTurn);
}
