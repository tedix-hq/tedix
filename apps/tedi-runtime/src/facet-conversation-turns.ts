import type { EmbeddedUsageAttribution } from "@tedix/api-contract/schemas/embedded-usage-attribution";
import { releaseOnExit } from "./rpc-lifetime";
import {
	assertOriginalExecutionRestriction,
	resolveTurnExecutionRestriction,
} from "./turn-execution-restriction";
import {
	evaluationSessionKey,
	type EvaluationAdmission,
} from "./evaluation-context";
import { configuredRuntimeTools } from "./configured-tool-surface";
import type { DelegationAuthorityEnvelope } from "@tedix/api-contract/schemas/kernel-runtime";
import {
	buildDanglingTurnAnalyticsDataPoint,
	hashAnalyticsLabel,
} from "@tedix/api-contract/schemas/mcp-analytics";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { type CallerTrustTier } from "@tedix/mcp-shared/auth/caller-trust";
import {
	selectSessionContext,
	type TediSessionModelIdentity,
} from "@tedix/tedi-session/session-harness";
import { deriveIdempotencyKey } from "@tedix/tedi-session/session-repo";
import { type AudioAttachment, type TurnImagePart } from "@tedix/voice/stt";
import type { SessionMessage } from "agents/sessions";
import { tool, type ToolSet } from "ai";
import { REPOSITORY_FEEDBACK_WAIT_TOOL } from "./repository-feedback-wait";
import {
	type AdaptiveLearningMode,
	adaptiveLearningModeForTurn,
} from "./adaptive-learning";
import type { RecentTurn } from "./bridge-turn-input";
import type { ChatTurnParams } from "./chat-turn-input";
import { executeRuntimeAdapterTurn } from "@tedix/context-core/runtime-adapter";
import { cloudflareRuntimeAdapter } from "./cloudflare-runtime-adapter";
import {
	ConversationFacet,
	type FacetBudgetStopReason,
} from "./conversation-facet";
import {
	delegatedTurnAuthority,
	type DelegationAuthorityMode,
} from "./delegation-authority";
import {
	findDanglingUserTurnAgeMs,
	isDuplicateWorkflowInstanceError,
	recordQueuedChatTurn,
	settledChatTurnReceipt,
} from "./durable-messages-send";
import {
	type FacetHistoryInput,
	hydrateFacetHistory,
} from "./facet-history-context";
import {
	type FacetStreamFrame,
	parseFacetStreamFrames,
} from "./facet-stream-frames";
import { describeFacetTools } from "./facet-tool-descriptors";
import { inferenceSource } from "./inference-guardrails";
import { buildRunId, buildWorkflowInstanceId } from "./ledger-mirror";
import { generationForSurface, type ModelPolicySurface } from "./model-policy";
import {
	isDurableObjectDeploymentResetError,
	recoverDurableObjectDeploymentReset,
} from "./durable-object-recovery";
import {
	type ConversationTurnStage,
	logTediConversationTurnFailure,
	logTediFacetBudgetStop,
	logTediRuntimeFailure,
	runtimeFailureType,
} from "./runtime-failure-log";
import { settledDelegatedReply } from "./runtime-tool-guidance";
import { type FacetTurnUsage } from "./step-telemetry";
import {
	type WorkflowImageRef,
	workflowImageUri,
} from "./workflow-image-handoff";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";

/**
 * Char cap for hydrating a pre-cutover MCP/mesh conversation's parent-side
 * history into its ConversationFacet's first turn.
 * Wider than the judge cap: mesh conversations legitimately carry context.
 */
const CONVERSATION_FACET_HYDRATION_CHAR_CAP = 12_000;

export const facetConversationTurns = {
	async runConversationFacetTurn(
		this: RuntimeFacetTurnsHost,
		input: {
			sessionKey: string;
			/** Member who started the turn; their credit cap applies to its model calls. */
			actingUserId?: string;
			guardedUserText: string;
			userTs: number;
			system: string;
			runId: string;
			maxSteps: number | null;
			executionRestriction?: ChatTurnParams["executionRestriction"];
			tools: ToolSet;
			authorityEnvelope?: DelegationAuthorityEnvelope;
			authorityMode?: DelegationAuthorityMode;
			delegated?: boolean;
			delegationBudget?: ChatTurnParams["delegationBudget"];
			/** Vision-capable image attachments resolved by the parent (FAIL-SOFT
			 * empty on non-vision deployments) — carried through the facet boundary
			 * as UIMessage file parts. */
			images?: TurnImagePart[];
			/** Durable workflow images remain private references through Pi state. */
			imageRefs?: WorkflowImageRef[];
			/** Which migrated surface is running this turn (AE observability). */
			surface: "mcp" | "email";
			/** Server-derived trigger class for AI Gateway cost attribution. */
			source?: string;
			/** Concrete Work Item behind this turn (kernel delegation / work-order
			 * dispatch). Threaded into `cf-aig-metadata` attribution so gateway cost
			 * rows carry a purpose-linked id instead of the `system:mcp` fallback,
			 * so run purpose stays recoverable. */
			workItemId?: string;
			/** Trusted skill-run id for gateway cost attribution only. */
			gatewayAttributionRunId?: string;
			/**
			 * Source notifications rebuild continuity from canonical Tedix state and
			 * must not replay the prior wake's derived Pi transcript.
			 */
			freshHistory?: boolean;
			durableSubmissionId?: string;
			/**
			 * Which model-policy surface pays for this turn. Derived from the existing
			 * trusted-scheduler signal (`trustedInstructionOrigin === "cron"`), NOT from
			 * anything a tenant can set. Omitted → `"chat"` (interactive), which
			 * resolves exactly as before the per-surface refs existed.
			 */
			modelSurface?: Exclude<ModelPolicySurface, "synthesis">;
			/** Replaces the surface's model and generation for this turn only. */
			turnModel?: ChatTurnParams["turnModel"];
		},
	): Promise<{
		assistantText: string;
		turnError: string | null;
		modelIdentity?: TediSessionModelIdentity;
		/** Aggregate model-reported token usage for the turn (facet-owned loop),
		 * absent when no step reported it (null-absent). */
		usage?: FacetTurnUsage;
		/** Present when the facet's mid-turn budget gate stopped the loop early. */
		stopReason?: FacetBudgetStopReason;
	}> {
		const executionRestriction = resolveTurnExecutionRestriction(
			input.executionRestriction,
			input,
		);
		const effectiveTools = executionRestriction ? {} : input.tools;
		await this.acceptRuntimeTurn(
			input.runId,
			input.sessionKey,
			{
				...input,
				tools: describeFacetTools(
					configuredRuntimeTools(
						effectiveTools,
						this.state.toolPolicy?.runtimeTools,
					),
				),
			},
			true,
		);
		this.activeFacetTurnTools.set(
			input.runId,
			configuredRuntimeTools(
				effectiveTools,
				this.state.toolPolicy?.runtimeTools,
			),
		);
		this.activeFacetTurnConversations.set(
			input.runId,
			buildTediConversationId({
				tediRef: this.state.slug || this.state.tediId,
				sessionKey: input.sessionKey,
			}),
		);
		// Per-tool authority exists only for a delegation carrying an earned
		// grant; an envelope-less delegation runs on the supervised ceiling alone.
		const turnAuthority = delegatedTurnAuthority({
			delegated: input.delegated,
			envelope: input.authorityEnvelope,
			mode: input.authorityMode,
		});
		if (turnAuthority) {
			this.activeFacetTurnAuthorities.set(input.runId, turnAuthority);
		}
		const facetName = input.sessionKey.replace(/[^a-zA-Z0-9_-]/g, "_");
		const t0 = Date.now();
		let firstFacetTurn = false;
		let stage: ConversationTurnStage = "configure";
		try {
			const configuredTools = configuredRuntimeTools(
				effectiveTools,
				this.state.toolPolicy?.runtimeTools,
			);
			const toolDescriptors = describeFacetTools(configuredTools).filter(
				(tool) =>
					tool.name !== REPOSITORY_FEEDBACK_WAIT_TOOL ||
					Object.hasOwn(configuredTools, "open_computer"),
			);
			const source =
				input.source ?? inferenceSource(input.sessionKey, input.surface);
			const modelSurface = input.modelSurface ?? "chat";
			const surfaceModel = this.modelOverrideForSurface(modelSurface);
			const modelOverride = input.turnModel
				? { modelRef: input.turnModel.modelRef }
				: surfaceModel;
			// A turn model replaces the tedi's generation settings too, unless it
			// brings none and names the model the tedi would have used anyway.
			const ownGeneration =
				!input.turnModel ||
				(!input.turnModel.generation &&
					input.turnModel.modelRef === surfaceModel?.modelRef);
			// Adaptive routing is authority, not a property a model ref grants itself.
			// Ordinary chat, agent, and background turns use the platform default;
			// Model routing does not replace deterministic authority or Work admission.
			const adaptiveRouting = {
				surface: modelSurface,
				authority: input.authorityEnvelope ? "authority-sensitive" : "ordinary",
				reproducibility: "adaptive",
				sovereignty: "unconstrained",
			} as const;
			const turnConfiguration = {
				executionRestriction: executionRestriction ?? null,
				delegationBudget: input.delegationBudget,
				delegated: input.delegated === true,
				observerModelRef:
					this.modelOverrideForSurface("observer")?.modelRef ?? null,
				observerDeployment: this.modelOverrideForSurface(
					"observer",
				)?.modelRef.startsWith("azure-openai/")
					? this.observerDeploymentForTurn()
					: null,
				generation: ownGeneration
					? generationForSurface(
							this.runtimeConfigCache.modelPolicy,
							modelSurface,
						)
					: (input.turnModel?.generation ?? {}),
				adaptiveRouting,
				aigMetadata: this.tediAigMetadata(source, {
					runId: input.gatewayAttributionRunId ?? input.runId,
					sessionKey: input.sessionKey,
					...(input.workItemId ? { workItemId: input.workItemId } : {}),
					...(input.actingUserId ? { actingUserId: input.actingUserId } : {}),
				}),
				maxSteps: input.maxSteps,
				// Per-SURFACE model selection: a scheduled turn can run on
				// `cronModelRef` while the same tedi keeps `chatModelRef` for
				// interactive work. No cron ref set → identical to before.
				modelRef: modelOverride?.modelRef ?? null,
				runId: input.runId,
				sessionKey: input.sessionKey,
				system: input.system,
				stableSystemPrefix: input.system.startsWith(this.state.systemPrompt)
					? this.state.systemPrompt
					: null,
				promptCacheSurface: input.surface,
				toolDescriptors,
			};
			const scope = {
				orgId: this.state.orgId,
				tediId: this.state.tediId,
				runId: input.runId,
				sessionKey: input.sessionKey,
			};
			const durableSubmissionId =
				input.durableSubmissionId ??
				(input.images?.length ? undefined : input.runId);
			const execute = async () => {
				stage = "open_facet";
				const facet = await this.subAgent(ConversationFacet, facetName);
				using _facet = releaseOnExit(facet);
				const turnCountHint = await facet.completedTurnCount();
				stage = "load_history";
				const firstTurnText = input.freshHistory
					? input.guardedUserText
					: await this.hydrateFirstFacetTurnText({
							runId: input.runId,
							priorTurnCount: turnCountHint,
							sessionKey: input.sessionKey,
							text: input.guardedUserText,
							userTs: input.userTs,
						});
				stage = "run_turn";
				return await executeRuntimeAdapterTurn({
					adapter: cloudflareRuntimeAdapter(scope, facet),
					scope,
					control: {
						assertActive: () => this.assertChatTurnActive(input.runId),
					},
					payload: {
						configuration: turnConfiguration,
						text: input.guardedUserText,
						firstTurnText,
						freshHistory: input.freshHistory,
						durableSubmissionId,
						...(input.images?.length ? { images: input.images } : {}),
						...(input.imageRefs?.length ? { imageRefs: input.imageRefs } : {}),
					},
				});
			};
			const { output, receipt } = durableSubmissionId
				? await recoverDurableObjectDeploymentReset(execute)
				: await execute();
			const { priorTurnCount, result } = output;
			console.log("[runtime-adapter] turn returned", receipt);
			firstFacetTurn = priorTurnCount === 0;
			if (result.stopReason) {
				logTediFacetBudgetStop(
					"conversation",
					result.stopReason,
					result.budgetName ?? result.stopReason,
				);
			}
			console.log("[conversation-facet] turn complete", {
				facetName,
				requestId: result.requestId,
				sessionKey: input.sessionKey,
				totalMs: Date.now() - t0,
				turnCount: result.turnCount,
				turnMs: result.turnMs,
			});
			this.emitFacetTurnDatapoint({
				surface: input.surface,
				outcome: "complete",
				facetNameHash: hashAnalyticsLabel(facetName),
				turnMs: result.turnMs,
				totalMs: Date.now() - t0,
				firstFacetTurn,
				turnCount: result.turnCount,
			});
			stage = "finish_receipt";
			return {
				assistantText: await this.actionReceiptJournal.finish(
					input.runId,
					input.delegated
						? settledDelegatedReply(result.assistantText)
						: result.assistantText,
				),
				turnError: null,
				modelIdentity: result.modelIdentity,
				...(result.usage ? { usage: result.usage } : {}),
				...(result.stopReason ? { stopReason: result.stopReason } : {}),
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logTediConversationTurnFailure(
				error,
				stage,
				isDurableObjectDeploymentResetError(error) ? "warn" : "error",
			);
			this.emitFacetTurnDatapoint({
				surface: input.surface,
				outcome: "error",
				errorClass: runtimeFailureType(error),
				facetNameHash: hashAnalyticsLabel(facetName),
				totalMs: Date.now() - t0,
				firstFacetTurn,
			});
			return { assistantText: "", turnError: message };
		} finally {
			this.activeFacetTurnTools.delete(input.runId);
			this.activeTurnAborts.delete(input.runId);
			this.activeFacetTurnConversations.delete(input.runId);
			this.activeFacetTurnAuthorities.delete(input.runId);
		}
	},
	/**
	 * Pre-cutover continuity: on a conversation's FIRST facet turn, prepend a
	 * capped render of its harness history so the facet doesn't start blind.
	 * Fail-soft — the facet's own history is canonical thereafter. Shared by
	 * the MCP/mesh turn and the Tedix OS SSE turn.
	 */
	async hydrateFirstFacetTurnText(
		this: RuntimeFacetTurnsHost,
		input: FacetHistoryInput,
	): Promise<string> {
		return hydrateFacetHistory(
			input,
			() =>
				this.sessionHarness.buildContext(input.sessionKey, {
					excludeUserTs: input.userTs,
					requireContent: true,
				}),
			CONVERSATION_FACET_HYDRATION_CHAR_CAP,
		);
	},
	/**
	 * Facet-per-conversation Tedix OS SSE turn: run a
	 * `streamChatTurn` text turn on the conversation's OWN Pi facet and
	 * pump its NDJSON frame stream live — `onDelta` fires per text-delta
	 * chunk (true token streaming; the legacy tool loop only ever emitted one
	 * terminal delta when tools were in play). The parent keeps the identical
	 * settlement contract as the legacy path: harness appends, run events,
	 * memory effects, ledger mirror, and the `{tediId}:chat:{clientRequestId}`
	 * runId dedup are all performed by the caller AFTER this resolves, in the
	 * same order as before. Fail-soft: any facet/pump failure returns a
	 * `turnError` — a normal turn error frame for the Tedix OS, never a dropped
	 * turn or hung stream.
	 */
	async streamConversationFacetTurn(
		this: RuntimeFacetTurnsHost,
		input: {
			durableSubmissionId?: string;
			messengerMetadata?: Record<string, unknown>;
			originalUiMessage?: SessionMessage;
			regenerationOf?: string;
			sessionKey: string;
			userText: string;
			userTs: number;
			system: string;
			runId: string;
			maxSteps: number | null;
			tools: ToolSet;
			onDelta: (text: string) => void;
			/** Raw AI SDK chunk sink — the full frame taxonomy (tool/data/metadata)
			 * the Tedix OS replays through `processChunk`. Optional: text-only callers
			 * (voice) pass just `onDelta`. */
			onChunk?: (body: string) => void;
			/** Vision-capable image attachments resolved by the parent (FAIL-SOFT
			 * empty on non-vision deployments) — carried through the facet boundary
			 * as UIMessage file parts. */
			images?: TurnImagePart[];
			/** Server-derived trigger class for AI Gateway cost attribution. */
			source?: string;
			modelRefOverride?: string;
			maxOutputTokensOverride?: number;
			embeddedAttribution?: EmbeddedUsageAttribution;
			/** Explicit per-turn thinking effort, already checked at the edge against
			 * the chosen model's declared reasoning capability. */
			reasoningEffortOverride?: "none" | "low" | "medium" | "high";
		},
	): Promise<{
		assistantText: string;
		turnError: string | null;
		/** Aggregate model-reported token usage for the turn (from the done frame),
		 * absent when no step reported it (null-absent). */
		usage?: FacetTurnUsage;
		/** Present when the facet's mid-turn budget gate stopped the loop early. */
		stopReason?: FacetBudgetStopReason;
	}> {
		await this.acceptRuntimeTurn(
			input.runId,
			input.sessionKey,
			{
				...input,
				tools: describeFacetTools(
					configuredRuntimeTools(
						input.tools,
						this.state.toolPolicy?.runtimeTools,
					),
				),
			},
			true,
		);
		this.activeFacetTurnTools.set(
			input.runId,
			configuredRuntimeTools(input.tools, this.state.toolPolicy?.runtimeTools),
		);
		this.activeFacetTurnConversations.set(
			input.runId,
			buildTediConversationId({
				tediRef: this.state.slug || this.state.tediId,
				sessionKey: input.sessionKey,
			}),
		);
		const facetName = input.sessionKey.replace(/[^a-zA-Z0-9_-]/g, "_");
		const t0 = Date.now();
		let firstFacetTurn = false;
		try {
			const facet = await this.subAgent(ConversationFacet, facetName);
			using _facet = releaseOnExit(facet);
			const toolDescriptors = describeFacetTools(
				configuredRuntimeTools(
					input.tools,
					this.state.toolPolicy?.runtimeTools,
				),
			);
			const source =
				input.source ?? inferenceSource(input.sessionKey, "operator");
			const imageRefs = input.images?.length
				? await this.prepareNativeConversationImages({
						runId: input.runId,
						operationId: input.durableSubmissionId ?? input.runId,
						sessionKey: input.sessionKey,
						images: input.images,
					})
				: [];
			let imageIndex = 0;
			const originalUiMessage = input.originalUiMessage
				? {
						...input.originalUiMessage,
						parts: input.originalUiMessage.parts.map((part) => {
							if (
								part.type !== "file" ||
								typeof part.mediaType !== "string" ||
								!part.mediaType.startsWith("image/")
							)
								return part;
							const ref = imageRefs[imageIndex++];
							if (!ref)
								throw new Error(
									"Authored UI image has no immutable native image reference",
								);
							return { ...part, url: workflowImageUri(ref) };
						}),
					}
				: undefined;
			const turnConfiguration = {
				turnMetadata: input.messengerMetadata ?? null,
				observerModelRef:
					this.modelOverrideForSurface("observer")?.modelRef ?? null,
				observerDeployment: this.modelOverrideForSurface(
					"observer",
				)?.modelRef.startsWith("azure-openai/")
					? this.observerDeploymentForTurn()
					: null,
				adaptiveRouting: null,
				generation: generationForSurface(
					this.runtimeConfigCache.modelPolicy,
					"chat",
				),
				aigMetadata: {
					...this.tediAigMetadata(source, {
						runId: input.runId,
						sessionKey: input.sessionKey,
					}),
					embeddedAttribution: input.embeddedAttribution,
				},
				maxSteps: input.maxSteps,
				maxOutputTokens: input.maxOutputTokensOverride,
				// The facet applies short-turn defaults against its admitted catalog.
				reasoning: input.reasoningEffortOverride ?? null,
				modelRef:
					input.modelRefOverride ??
					this.modelOverrideForTurn()?.modelRef ??
					null,
				runId: input.runId,
				sessionKey: input.sessionKey,
				system: input.system,
				toolDescriptors,
			};
			const turnCountHint = await facet.completedTurnCount();
			firstFacetTurn = turnCountHint === 0;
			const text = await this.hydrateFirstFacetTurnText({
				runId: input.runId,
				priorTurnCount: turnCountHint,
				sessionKey: input.sessionKey,
				text: input.userText,
				userTs: input.userTs,
			});
			const stream = await facet.streamConfiguredConversationTurn({
				configuration: turnConfiguration,
				durableSubmissionId: input.durableSubmissionId ?? input.runId,
				originalUiMessage,
				regenerationOf: input.regenerationOf,
				text: input.userText,
				firstTurnText: text,
				...(imageRefs.length ? { imageRefs } : {}),
			});
			const reader = stream.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			let done: Extract<FacetStreamFrame, { kind: "done" }> | null = null;
			let turnError: string | null = null;
			const consume = (frames: FacetStreamFrame[]) => {
				for (const frame of frames) {
					if (frame.kind === "delta") {
						input.onDelta(frame.text);
					} else if (frame.kind === "chunk") {
						input.onChunk?.(frame.body);
					} else if (frame.kind === "done") {
						done = frame;
					} else if (frame.kind === "error") {
						turnError = frame.message;
					}
				}
			};
			while (true) {
				const chunk = await reader.read();
				if (chunk.done) break;
				buffer += decoder.decode(chunk.value, { stream: true });
				const parsed = parseFacetStreamFrames(buffer);
				buffer = parsed.rest;
				consume(parsed.frames);
			}
			buffer += decoder.decode();
			consume(parseFacetStreamFrames(`${buffer}\n`).frames);
			if (turnError) {
				this.emitFacetTurnDatapoint({
					surface: "sse",
					outcome: "error",
					errorClass: "FacetStreamErrorFrame",
					facetNameHash: hashAnalyticsLabel(facetName),
					totalMs: Date.now() - t0,
					firstFacetTurn,
				});
				return { assistantText: "", turnError };
			}
			if (!done) {
				// Stream closed without a terminal frame (parent/facet eviction
				// mid-turn) — surface as a turn error; the Tedix OS retries under the
				// same clientRequestId⇒runId dedup contract.
				this.emitFacetTurnDatapoint({
					surface: "sse",
					outcome: "error",
					errorClass: "FacetStreamNoTerminalFrame",
					facetNameHash: hashAnalyticsLabel(facetName),
					totalMs: Date.now() - t0,
					firstFacetTurn,
				});
				return {
					assistantText: "",
					turnError: "facet stream ended without a terminal frame",
				};
			}
			const settled: Extract<FacetStreamFrame, { kind: "done" }> = done;
			firstFacetTurn = settled.turnCount === 1;
			if (settled.stopReason) {
				logTediFacetBudgetStop(
					"sse",
					settled.stopReason,
					settled.budgetName ?? settled.stopReason,
				);
			}
			console.log("[conversation-facet] sse turn complete", {
				facetName,
				requestId: settled.requestId,
				sessionKey: input.sessionKey,
				totalMs: Date.now() - t0,
				turnCount: settled.turnCount,
				turnMs: settled.turnMs,
			});
			this.emitFacetTurnDatapoint({
				surface: "sse",
				outcome: "complete",
				facetNameHash: hashAnalyticsLabel(facetName),
				turnMs: settled.turnMs,
				totalMs: Date.now() - t0,
				firstFacetTurn,
				turnCount: settled.turnCount,
			});
			return {
				assistantText: await this.actionReceiptJournal.finish(
					input.runId,
					settled.text,
				),
				turnError: null,
				...(settled.usage ? { usage: settled.usage } : {}),
				...(settled.stopReason ? { stopReason: settled.stopReason } : {}),
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logTediRuntimeFailure("tedi.facet.sse_turn_failed", error, "error");
			this.emitFacetTurnDatapoint({
				surface: "sse",
				outcome: "error",
				errorClass: runtimeFailureType(error),
				facetNameHash: hashAnalyticsLabel(facetName),
				totalMs: Date.now() - t0,
				firstFacetTurn,
			});
			return { assistantText: "", turnError: message };
		} finally {
			this.activeFacetTurnTools.delete(input.runId);
			this.activeTurnAborts.delete(input.runId);
			this.activeFacetTurnConversations.delete(input.runId);
		}
	},
	/**
	 * Dangling-turn telemetry: before this turn appends its user message, check
	 * whether the in-memory recent-window cache has an old trailing user row.
	 * This is a diagnostic correlation, not canonical evidence that a D1 run
	 * lacks a terminal. Log-only, fail-soft, and never a settlement/watchdog gate.
	 */
	logDanglingTurnIfAny(
		this: RuntimeFacetTurnsHost,
		sessionKey: string,
		surface: string,
	): void {
		try {
			const turns = selectSessionContext(
				this.sessionRepo.listTurns(),
				sessionKey,
			);
			const ageMs = findDanglingUserTurnAgeMs(turns, Date.now());
			if (ageMs != null) {
				console.warn("[dangling-turn] prior cache ends with old user row", {
					ageMs: Math.round(ageMs),
					sessionKey,
					surface,
				});
				try {
					this.env.RUNTIME_ANALYTICS?.writeDataPoint(
						buildDanglingTurnAnalyticsDataPoint({
							surface,
							tediId: this.state.tediId ?? "",
							sessionKeyHash: hashAnalyticsLabel(sessionKey),
							ageMs: Math.round(ageMs),
						}),
					);
				} catch {
					/* AE write is best-effort */
				}
			}
		} catch {
			// Telemetry only — never let detection interfere with the turn.
		}
	},
	/** Dispatch durable chat and acknowledge after its canonical task is pollable. */
	async runDurableChatTurn(
		this: RuntimeFacetTurnsHost,
		input: {
			evaluation?: import("./evaluation-context").EvaluationAdmission;
			executionRestriction?: ChatTurnParams["executionRestriction"];
			noFunds?: boolean;
			sessionKey: string;
			text: string;
			traceId?: string;
			clientRequestId: string;
			attachments?: AudioAttachment[];
			/** Explicit caller override (sync-inject threads the payload's
			 * learning_mode); absent ⇒ derived from the resolved user text. */
			learningMode?: AdaptiveLearningMode;
			callerTrust?: CallerTrustTier;
			gatewayAttributionRunId?: string;
			actingUserId?: string;
		},
	): Promise<{
		ok: true;
		run_id: string;
		session_key: string;
		assistant: { role: "assistant"; content: string; ts: number } | null;
		pending?: true;
		model_identity?: TediSessionModelIdentity;
	}> {
		await this.ensureIdentity();
		const { tediId, slug } = this.state;
		if (input.evaluation && input.noFunds)
			throw new Error("Evaluation inference requires available funds");
		const executionRestriction = resolveTurnExecutionRestriction(
			input.executionRestriction,
			input,
		);
		const sessionKey = input.evaluation
			? evaluationSessionKey(buildRunId(tediId, input.clientRequestId, "mcp"))
			: input.sessionKey;
		this.logDanglingTurnIfAny(sessionKey, "runDurableChatTurn");
		const runId = buildRunId(tediId, input.clientRequestId, "mcp");
		return this.imageCleanupJournal().withRun(runId, async () => {
			if (await this.isWorkflowRunCanceled(runId))
				throw new Error(`Tedi run ${runId} cancelled`);
			await assertOriginalExecutionRestriction(
				this.ctx.storage,
				runId,
				executionRestriction,
			);
			const assistantKey = deriveIdempotencyKey(runId, "assistant");

			// Redelivery fast-path: THIS turn already settled (same client_request_id
			// ⇒ same `{runId}:2` keyed row) — return it without re-dispatching.
			const settled = this.sessionRepo.findTurnByIdempotencyKey(
				sessionKey,
				assistantKey,
			);
			if (settled) {
				await assertOriginalExecutionRestriction(
					this.ctx.storage,
					runId,
					executionRestriction,
					true,
				);
				return await settledChatTurnReceipt(await this.getPlatformClient(), {
					runId,
					sessionKey,
					assistant: settled,
				});
			}

			// A request trace identifies one delivery, not the accepted turn input.
			const { traceId: _deliveryTraceId, ...admittedInput } = input;
			await this.acceptRuntimeTurn(runId, sessionKey, admittedInput);
			await this.assertChatTurnActive(runId);
			const resolved = await this.resolveAttachmentTurn(
				input.text.trim(),
				input.attachments,
				{ runId, sessionKey, actingUserId: input.actingUserId },
			);
			const userText = resolved.content.trim();
			if (!userText) throw new Error("text is required");
			const workflowInstanceId = buildWorkflowInstanceId(input.clientRequestId);
			const imageRefs = await this.prepareWorkflowImages(
				runId,
				workflowInstanceId,
				resolved.images,
				sessionKey,
			);
			const conversationId = buildTediConversationId({
				tediRef: slug || tediId,
				sessionKey,
			});
			const originalDispatch = await this.ctx.storage.get<{
				params: ChatTurnParams;
			}>(`runtime-admission-workflow:${runId}`);
			if (
				originalDispatch !== undefined &&
				(!Number.isSafeInteger(originalDispatch?.params?.userTs) ||
					originalDispatch.params.userTs < 0)
			)
				throw new Error("Original admitted workflow timestamp unavailable");
			// Redelivery retains the timestamp in the original immutable dispatch.
			// The dispatch guard still compares every parameter before returning.
			const userTs = originalDispatch?.params.userTs ?? Date.now();
			// Each gateway retry carries its own request trace; the turn keeps the first.
			const traceId = originalDispatch
				? originalDispatch.params.traceId
				: input.traceId;
			const learningMode =
				input.learningMode ?? adaptiveLearningModeForTurn({ userText });
			const recorded = await this.recordWorkflowDispatch(workflowInstanceId, {
				runId,
				traceId,
				sessionKey,
				userText,
				userTs,
			});
			if (!recorded)
				throw new Error(
					`Cannot dispatch tedi run ${runId}: durable context unavailable`,
				);
			if (await this.isWorkflowRunCanceled(runId)) {
				await this.clearWorkflowDispatch(workflowInstanceId, "cancelled");
				throw new Error(`Tedi run ${runId} cancelled`);
			}
			await this.imageCleanupJournal().beforeDispatch(
				runId,
				workflowInstanceId,
			);
			try {
				await this.dispatchAdmittedChatWorkflow(
					"CHAT_TURN_WORKFLOW",
					{
						agentName: this.name,
						sessionKey,
						userText,
						...(imageRefs?.length ? { imageRefs } : {}),
						userTs,
						conversationId,
						runId,
						traceId,
						clientRequestId: input.clientRequestId,
						learningMode:
							input.noFunds || input.evaluation || executionRestriction
								? "disabled"
								: learningMode,
						evaluation: input.evaluation,
						executionRestriction,
						callerTrust: input.callerTrust,
						gatewayAttributionRunId: input.gatewayAttributionRunId,
						noFunds: input.noFunds,
						...(input.actingUserId ? { actingUserId: input.actingUserId } : {}),
					},
					// Same explicit binding as the async-inject dispatch: the binding
					// can't be auto-detected from the class name in this context.
					{ id: workflowInstanceId, agentBinding: "TEDI_AGENT" },
				);
			} catch (e) {
				if (!isDuplicateWorkflowInstanceError(e)) {
					// An ambiguous dispatch must never start a second inline execution.
					throw new Error(
						`Tedi run ${runId} dispatch outcome is unknown. Read its status or retry with the same client_request_id.`,
						{ cause: e },
					);
				}
				await this.reconcileChatWorkflowTerminal({
					workflowInstanceId,
					attempt: 0,
				});
			}
			await recordQueuedChatTurn(await this.getPlatformClient(), {
				tediId,
				runId,
				conversationId,
				userTs,
				sessionKey,
				traceId: input.traceId,
			});

			return {
				ok: true as const,
				run_id: runId,
				session_key: sessionKey,
				assistant: null,
				pending: true as const,
			};
		});
	},
	/**
	 * Land a COMPACT recap of a finished live voice call into the canonical
	 * session — the durable record of the call. Mirrors the runtime's
	 * recap-to-session: the call's lasting memory is a single
	 * ledger-mirrored session turn, NOT the voice package's ephemeral
	 * `cf_voice_messages` SQLite table (which lives in the SIBLING `VoiceCallDO`
	 * and holds zero canonical state).
	 *
	 * Unlike a chat turn this does NOT call the model — the recap text is
	 * pre-formatted by the sibling DO ({@link buildVoiceCallRecap}). It is landed
	 * as a user-marker / assistant-recap pair through the SAME
	 * `TediSessionHarness` + `onBridgeTurn` + `onLedgerMirror` fan-out the chat /
	 * MCP turns use, surface-tagged `voice`, so the recap appears in the ledger,
	 * brain bridge, and daily log identically and the NEXT turn sees it as
	 * context. `clientRequestId` makes the runId stable so a redelivered recap
	 * (retry / reconnect) dedups to the same run.
	 */
	async landVoiceRecap(
		this: RuntimeFacetTurnsHost,
		input: {
			sessionKey: string;
			recap: string;
			clientRequestId: string;
		},
	): Promise<{ ok: true; session_key: string; run_id: string }> {
		const recap = input.recap.trim();
		if (!recap) throw new Error("recap is required");
		await this.ensureIdentity();
		const { tediId } = this.state;
		const runId = buildRunId(tediId, input.clientRequestId, "voice");
		await this.acceptRuntimeTurn(runId, input.sessionKey, {
			kind: "voice_recap",
			input,
		});

		const userTurn: RecentTurn = {
			role: "user",
			content: "(live voice call ended)",
			sessionKey: input.sessionKey,
			ts: Date.now(),
		};
		const assistantTurn: RecentTurn = {
			role: "assistant",
			content: recap,
			sessionKey: input.sessionKey,
			ts: Date.now() + 1,
		};

		// Durable, deduped append through the body-neutral harness — same path the
		// chat/MCP turns use, keyed on `{runId}:user` / `{runId}:assistant`.
		await this.sessionHarness.appendTurn(
			input.sessionKey,
			userTurn,
			deriveIdempotencyKey(runId, "user"),
		);
		await this.sessionHarness.appendTurn(
			input.sessionKey,
			assistantTurn,
			deriveIdempotencyKey(runId, "assistant"),
		);

		// Same post-turn fan-out, surface-tagged `voice`. Brain bridge + ledger
		// mirror + daily log + compaction all run off the canonical queue, so the
		// recap is durable proof and feeds memory without an LLM round-trip.
		await this.dispatchTurnMemoryEffects({
			user: userTurn,
			assistant: assistantTurn,
			runId,
			origin: "voice",
			sessionKey: input.sessionKey,
		});
		void this.queue(
			"onLedgerMirror",
			{
				sessionKey: input.sessionKey,
				user: userTurn,
				assistant: assistantTurn,
				runId,
				origin: "voice" as const,
			},
			{ retry: { maxAttempts: 5 } },
		).catch((e) => {
			logTediRuntimeFailure("tedi.runtime.voice_ledger_mirror_queue_failed", e);
		});
		await this.enqueueCompaction(input.sessionKey);

		return { ok: true, session_key: input.sessionKey, run_id: runId };
	},
};
