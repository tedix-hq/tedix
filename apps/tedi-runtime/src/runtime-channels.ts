import { coreQueryDb } from "@tedix/db/core-store/scope";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { deriveIdempotencyKey } from "@tedix/tedi-session/session-repo";
import type { ToolSet } from "ai";
import { type NativeAcpTurnInput } from "./acp-channel";
import { billingPolicyDeniedWorkflowResult } from "./billing-reservation-client";
import { adaptiveLearningModeForTurn } from "./adaptive-learning";
import { preparedTedixMcpAITools } from "./ai-sdk-adapter";
import type { RecentTurn } from "./bridge-turn-input";
import { createRuntimePhaseTracker } from "./chat-runtime-phase";
import { finalizeSuccessfulChatStream } from "./chat-stream-finalization";
import { type FrameSink } from "./chat-stream-hub";
import { resolveChatContext } from "./chat-stream-input";
import { createToolInputProgress } from "./chat-tool-input-progress";
import { computerWorkspaceScope } from "./computer-workspace-scope";
import { recordMonthlyLimitPause } from "./cron-budget-control";
import { type FacetBudgetStopReason } from "./conversation-facet";
import type { AgentTediDO } from "./do";
import type { ActiveTurnBinding } from "./runtime-state";
import { embeddedToolFitGuidance } from "./embedded-tool-fit";
import { refuseOverEmbeddedTurnQuota } from "./embedded-turn-quota";
import { buildRunId, isEphemeralSession } from "./ledger-mirror";
import { createPageToolSet, PAGE_TOOLS_SYSTEM_NOTE } from "./page-tool-broker";
import { cacheOrderedSystemPrompt } from "./prompt-cache";
import { CODE_MODE_BATCHING_NOTE } from "./facet-turn-context";
import {
	logTediFacetBillingBudgetStop,
	logTediRuntimeFailure,
} from "./runtime-failure-log";
import { WORKSPACE_TOOLS_NOTE } from "./runtime-tool-guidance";
import { parseLastEventId } from "./sse-resume";
import { type FacetTurnUsage } from "./step-telemetry";
import { coreMemoryPromptBlock, tediMemoryTools } from "./tedi-memory-tools";
import {
	selectTrustedTurnTools,
	trustedTurnMemoryEffects,
	untrustedTurnSystemAddendum,
	untrustedTurnToolAllowlist,
} from "./turn-trust";
import { createWebSearchAiTools } from "./web-search-tool";
import { createPoppyAgentAiTools } from "./poppy-agent-tools";
import { tediLogRef } from "./turn-trigger";
export interface RuntimeChannelsHost {
	ensureIdentity: AgentTediDO["ensureIdentity"];
	state: AgentTediDO["state"];
	name: AgentTediDO["name"];
	sessionHarness: AgentTediDO["sessionHarness"];
	completeEmailTurn: AgentTediDO["completeEmailTurn"];
	activeEmailReplyRecipients: Map<string, string>;
	ctx: AgentTediDO["ctx"];
	env: AgentTediDO["env"];
	queue: AgentTediDO["queue"];
	dispatchTurnMemoryEffects: AgentTediDO["dispatchTurnMemoryEffects"];
	enqueueCompaction: AgentTediDO["enqueueCompaction"];
	replyToEmail: AgentTediDO["replyToEmail"];
	getMcpRuntime: AgentTediDO["getMcpRuntime"];
	getPlatformClient: AgentTediDO["getPlatformClient"];
	workspaceAiTools: AgentTediDO["workspaceAiTools"];
	browserAiTools: AgentTediDO["browserAiTools"];
	skillReadTool: AgentTediDO["skillReadTool"];
	durableCodemodeAiTools: AgentTediDO["durableCodemodeAiTools"];
	cronAiTool: AgentTediDO["cronAiTool"];
	workstationAiTool: AgentTediDO["workstationAiTool"];
	objectStoreAiTools: AgentTediDO["objectStoreAiTools"];
	r2SqlAiTool: AgentTediDO["r2SqlAiTool"];
	runConversationFacetTurn: AgentTediDO["runConversationFacetTurn"];
	effectiveStepCeiling: AgentTediDO["effectiveStepCeiling"];
	acceptRuntimeTurn: AgentTediDO["acceptRuntimeTurn"];
	resolveAttachmentTurn: AgentTediDO["resolveAttachmentTurn"];
	chatStreamHub: AgentTediDO["chatStreamHub"];
	cognitiveAddenda: AgentTediDO["cognitiveAddenda"];
	activeTurnBinding: AgentTediDO["activeTurnBinding"];
	streamConversationFacetTurn: AgentTediDO["streamConversationFacetTurn"];
	clearActiveTurn: AgentTediDO["clearActiveTurn"];
	onLedgerMirror: AgentTediDO["onLedgerMirror"];
	runtimeAdmission: AgentTediDO["runtimeAdmission"];
	emitFailureTraceBundle: AgentTediDO["emitFailureTraceBundle"];
	mirrorFailedTurn: AgentTediDO["mirrorFailedTurn"];
	sseControllerSink: AgentTediDO["sseControllerSink"];
	sseFrameEncoder: AgentTediDO["sseFrameEncoder"];
	pageToolBroker: AgentTediDO["pageToolBroker"];
}

export const runtimeChannels = {
	// ===========================================================================
	// Inbound surfaces
	// ===========================================================================

	async streamChatTurn(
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
		// The turn pump emits every frame into `chatStreamHub`, which assigns the resumable
		// `id: {runId}:{seq}` line and fans out to the live sink(s). A pre-run
		// validation error needs no id — there is no run to resume.
		if (!userMessage) {
			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(
							new TextEncoder().encode(
								`data: ${JSON.stringify({ kind: "error", message: "text is required" })}\n\n`,
							),
						);
						controller.close();
					},
				}),
				{
					status: 200,
					headers: {
						"Content-Type": "text/event-stream",
						"Cache-Control": "no-store",
						"X-Accel-Buffering": "no",
					},
				},
			);
		}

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
			let partialTextLength = 0;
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
									rank: (request) =>
										turnBinding.platform.rankDiscovery(request),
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
									getPlatform: () => this.getPlatformClient(),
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
					// Per turn: the counts are meaningless across turns and the map
					// would otherwise grow for the life of the Durable Object.
					const toolInputProgress = createToolInputProgress();
					// The loop starts in planning; the tracker stamps generating on the
					// first assistant text chunk and using_tool on each tool start.
					const phaseTracker = createRuntimePhaseTracker();
					try {
						this.chatStreamHub.emit(sseRunId, phaseTracker.start());
						const facetTurn = await this.streamConversationFacetTurn({
							durableSubmissionId: input.durableSubmissionId ?? sseRunId,
							messengerMetadata: input.messengerMetadata,
							originalUiMessage: input.originalUiMessage,
							regenerationOf: input.regenerationOf,
							...(turnImages.length > 0 ? { images: turnImages } : {}),
							maxSteps: this.effectiveStepCeiling(),
							onDelta: (text) => {
								if (!text) return;
								partialTextLength += text.length;
								this.chatStreamHub.emit(sseRunId, { kind: "delta", text });
							},
							onChunk: (body) => {
								this.chatStreamHub.emit(sseRunId, { kind: "chunk", body });
								const phase = phaseTracker.read(body);
								if (phase) this.chatStreamHub.emit(sseRunId, phase);
								// Display-only: a count, never the argument text it measures.
								const inputProgress = toolInputProgress.read(body);
								if (inputProgress)
									this.chatStreamHub.emit(sseRunId, inputProgress);
							},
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
						throw new Error(
							"Original Telegram answer settlement is incomplete",
						);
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
					recordMonthlyLimitPause(this.ctx.storage.kv, err, Date.now());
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
						partialTextLength,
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

		// Open the run + register THIS response's controller as the primary sink,
		// then kick the pump under `ctx.waitUntil`. The stream stays open until the
		// pump calls `closeRun` (done/error). A client drop → `cancel` detaches
		// only this sink; the pump keeps buffering for a resume GET.
		let primarySink: FrameSink | null = null;
		const stream = new ReadableStream<Uint8Array>({
			start: (controller) => {
				primarySink = this.sseControllerSink(controller);
				this.chatStreamHub.openRun(sseRunId, primarySink);
				this.ctx.waitUntil(runTurn());
			},
			cancel: () => {
				if (primarySink) this.chatStreamHub.detach(sseRunId, primarySink);
			},
		});

		return new Response(stream, {
			status: 200,
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-store",
				"X-Accel-Buffering": "no",
			},
		});
	},
	/** Adapt a ReadableStream controller to a hub {@link FrameSink}. */
	sseControllerSink(
		this: RuntimeChannelsHost,
		controller: ReadableStreamDefaultController<Uint8Array>,
	): FrameSink {
		this.sseFrameEncoder ??= new TextEncoder();
		const enc = this.sseFrameEncoder;
		return {
			// A write to a closed/cancelled controller THROWS — `ChatStreamHub`
			// catches it and drops the dead sink; that is how a disconnected client
			// is pruned from the live fan-out.
			write: (chunk) => controller.enqueue(enc.encode(chunk)),
			close: () => {
				try {
					controller.close();
				} catch {
					/* idempotent */
				}
			},
		};
	},
	/**
	 * GET `/__internal/chat/stream?run_id=…` — RESUME a chat turn's SSE stream.
	 * The initiating turn is a POST (message body); this GET lets a reconnecting
	 * `EventSource` re-attach with its `Last-Event-ID` (header, or `?last_event_id=`
	 * fallback) and receive exactly the missed frames then the live continuation.
	 * No message, no turn kicked — pure attach to the in-memory {@link chatStreamHub}.
	 * `no-run` (unknown run, or the DO evicted its buffer) → a typed `error` frame
	 * so the client re-sends rather than hanging.
	 */
	resumeChatStream(
		this: RuntimeChannelsHost,
		request: Request,
		url: URL,
	): Response {
		const runId = (url.searchParams.get("run_id") ?? "").trim();
		if (!runId) {
			return Response.json(
				{ ok: false, error: "run_id is required" },
				{ status: 400 },
			);
		}
		// First connect (no Last-Event-ID) → deliver the whole buffered stream from
		// seq 0 then go live: synthesize `seq:-1` so `resolve` replays every frame
		// after -1 (all of them). A real reconnect carries the header.
		const headerId = parseLastEventId(
			request.headers.get("Last-Event-ID") ??
				url.searchParams.get("last_event_id"),
		);
		const lastEventId = headerId ?? { runId, seq: -1 };
		const hub = this.chatStreamHub;
		let sink: FrameSink | null = null;
		const stream = new ReadableStream<Uint8Array>({
			start: (controller) => {
				sink = this.sseControllerSink(controller);
				const res = hub.attach(runId, sink, lastEventId);
				if (res.outcome === "fresh") {
					// No buffer to resume from (evicted / unknown / too far behind).
					// Tell the client to re-send the turn; keep the frame contract.
					try {
						sink.write(
							`data: ${JSON.stringify({ kind: "error", message: "stream_unavailable", reason: res.reason, recoverable: true })}\n\n`,
						);
					} catch {
						/* controller already gone */
					}
					try {
						controller.close();
					} catch {
						/* idempotent */
					}
				}
				// "attached-live" → sink stays subscribed for the continuation.
				// "replayed-terminated" → attach already replayed the tail + closed.
			},
			cancel: () => {
				if (sink) hub.detach(runId, sink);
			},
		});
		return new Response(stream, {
			status: 200,
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-store",
				"X-Accel-Buffering": "no",
			},
		});
	},
};
