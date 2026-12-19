import { type TediSessionModelIdentity } from "@tedix/tedi-session/session-harness";
import { deriveIdempotencyKey } from "@tedix/tedi-session/session-turns";
import {
	type AudioAttachment,
	resolveVoiceMessageContent,
	type TurnImagePart,
	type VoiceSttEnv,
} from "@tedix/voice/stt";
import {
	type AdaptiveLearningMode,
	adaptiveLearningModeForTurn,
} from "./adaptive-learning";
import type { RecentTurn } from "./bridge-turn-input";
import {
	attachmentImageModelRef,
	type AttachmentImageFacts,
} from "./attachment-image-route";
import { runtimeVoiceBilling } from "./voice-billing";
import { describeTurnImages } from "./image-description";
import { observerCompletion } from "./observer-llm";
import type { ChatTurnParams } from "./chat-turn-input";
import type { AgentTediDO } from "./do";
import { type DurableCodePause } from "./durable-codemode-lifecycle";
import { parseRunSurface } from "./ledger-turn-identity";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import { type FacetTurnUsage } from "./step-telemetry";
import { facetJudgeSynthesis } from "./facet-judge-synthesis";
import { facetTools } from "./facet-tools";
import { facetMcpPrepare } from "./facet-mcp-prepare";
import { facetConversationSession } from "./facet-conversation-session";
import { facetConversationTurns } from "./facet-conversation-turns";
import { facetWorkflowComputer } from "./facet-workflow-computer";
import { facetWorkflowDispatch } from "./facet-workflow-dispatch";
import { facetWorkflowLease } from "./facet-workflow-lease";
import { facetWorkflowTurns } from "./facet-workflow-turns";

/**
 * Minimal event frame helper. Used only
 * by the `ChatTurnWorkflow` callback path (`runFacetWorkflowTurn`,
 * `commitAssistantTurn`,
 * `onWorkflowError`) which still broadcasts streaming deltas + errors to any
 * connected WS clients. Native ACP turns emit the Agents UI stream separately.
 */
export function workflowEvent(
	name: string,
	payload: unknown,
	seq?: number,
): { type: "event"; event: string; payload: unknown; seq?: number } {
	const frame: {
		type: "event";
		event: string;
		payload: unknown;
		seq?: number;
	} = { type: "event", event: name, payload };
	if (seq !== undefined) frame.seq = seq;
	return frame;
}

export interface RuntimeFacetTurnsHost {
	env: AgentTediDO["env"];
	state: AgentTediDO["state"];
	acceptRuntimeTurn: AgentTediDO["acceptRuntimeTurn"];
	subAgent: AgentTediDO["subAgent"];
	tediAigMetadata: AgentTediDO["tediAigMetadata"];
	observerBeforeDispatch: AgentTediDO["observerBeforeDispatch"];
	sessionHarness: AgentTediDO["sessionHarness"];
	emitFacetTurnDatapoint: AgentTediDO["emitFacetTurnDatapoint"];
	modelOverrideForTurn: AgentTediDO["modelOverrideForTurn"];
	assertChatTurnActive: AgentTediDO["assertChatTurnActive"];
	facetDispatchJournal: AgentTediDO["facetDispatchJournal"];
	ctx: AgentTediDO["ctx"];
	getPlatformClient: AgentTediDO["getPlatformClient"];
	readWorkstationJobTool: AgentTediDO["readWorkstationJobTool"];
	bufferFacetToolCall: AgentTediDO["bufferFacetToolCall"];
	activeFacetTurnTools: AgentTediDO["activeFacetTurnTools"];
	activeTurnAborts: AgentTediDO["activeTurnAborts"];
	activeFacetTurnAuthorities: AgentTediDO["activeFacetTurnAuthorities"];
	eventOutbox: AgentTediDO["eventOutbox"];
	activeFacetTurnConversations: AgentTediDO["activeFacetTurnConversations"];
	activeEmailReplyRecipients: AgentTediDO["activeEmailReplyRecipients"];
	nativeToolLedger: AgentTediDO["nativeToolLedger"];
	completeFacetToolCall: AgentTediDO["completeFacetToolCall"];
	cronAiTool: AgentTediDO["cronAiTool"];
	publishRuntimeObservation: AgentTediDO["publishRuntimeObservation"];
	computerWorkspace: AgentTediDO["computerWorkspace"];
	getMcpRuntime: AgentTediDO["getMcpRuntime"];
	workspaceAiTools: AgentTediDO["workspaceAiTools"];
	browserAiTools: AgentTediDO["browserAiTools"];
	skillReadTool: AgentTediDO["skillReadTool"];
	durableCodemodeAiTools: AgentTediDO["durableCodemodeAiTools"];
	workstationAiTool: AgentTediDO["workstationAiTool"];
	objectStoreAiTools: AgentTediDO["objectStoreAiTools"];
	r2SqlAiTool: AgentTediDO["r2SqlAiTool"];
	cognitiveAddenda: AgentTediDO["cognitiveAddenda"];
	modelOverrideForSurface: AgentTediDO["modelOverrideForSurface"];
	observerDeploymentForTurn: AgentTediDO["observerDeploymentForTurn"];
	runtimeConfigCache: AgentTediDO["runtimeConfigCache"];
	actionReceiptJournal: AgentTediDO["actionReceiptJournal"];
	prepareNativeConversationImages: AgentTediDO["prepareNativeConversationImages"];
	sessionRepo: AgentTediDO["sessionRepo"];
	ensureIdentity: AgentTediDO["ensureIdentity"];
	logDanglingTurnIfAny: AgentTediDO["logDanglingTurnIfAny"];
	imageCleanupJournal: AgentTediDO["imageCleanupJournal"];
	isWorkflowRunCanceled: AgentTediDO["isWorkflowRunCanceled"];
	resolveAttachmentTurn: AgentTediDO["resolveAttachmentTurn"];
	/** The organization's model catalog and image residency for this turn. */
	attachmentImageFacts: () => Promise<AttachmentImageFacts>;
	prepareWorkflowImages: AgentTediDO["prepareWorkflowImages"];
	recordWorkflowDispatch: AgentTediDO["recordWorkflowDispatch"];
	clearWorkflowDispatch: AgentTediDO["clearWorkflowDispatch"];
	dispatchAdmittedChatWorkflow: AgentTediDO["dispatchAdmittedChatWorkflow"];
	name: AgentTediDO["name"];
	reconcileChatWorkflowTerminal: AgentTediDO["reconcileChatWorkflowTerminal"];
	dispatchTurnMemoryEffects: AgentTediDO["dispatchTurnMemoryEffects"];
	queue: AgentTediDO["queue"];
	enqueueCompaction: AgentTediDO["enqueueCompaction"];
	facetWorkflowTurns: AgentTediDO["facetWorkflowTurns"];
	facetTurnAdmission: AgentTediDO["facetTurnAdmission"];
	keepAliveWhile: AgentTediDO["keepAliveWhile"];
	armDelegatedWorkLeaseRenewal: AgentTediDO["armDelegatedWorkLeaseRenewal"];
	facetComputerReadDeps: AgentTediDO["facetComputerReadDeps"];
	commitFacetWorkflowSegment: AgentTediDO["commitFacetWorkflowSegment"];
	runFacetWorkflowTurnImpl: AgentTediDO["runFacetWorkflowTurnImpl"];
	scheduleEvery: AgentTediDO["scheduleEvery"];
	recordWorkflowCancellation: AgentTediDO["recordWorkflowCancellation"];
	cancelSchedule: AgentTediDO["cancelSchedule"];
	computerEnvironment: AgentTediDO["computerEnvironment"];
	stepEventSequence: AgentTediDO["stepEventSequence"];
	commitAssistantTurn: AgentTediDO["commitAssistantTurn"];
	ensureModelPolicy: AgentTediDO["ensureModelPolicy"];
	runJudgeFacetTurn: AgentTediDO["runJudgeFacetTurn"];
	runSynthesisFacetTurn: AgentTediDO["runSynthesisFacetTurn"];
	prepareMcpFacetTurn: AgentTediDO["prepareMcpFacetTurn"];
	activeTurnBinding: AgentTediDO["activeTurnBinding"];
	runConversationFacetTurn: AgentTediDO["runConversationFacetTurn"];
	effectiveStepCeiling: AgentTediDO["effectiveStepCeiling"];
	mcpRuntime: AgentTediDO["mcpRuntime"];
	clearActiveTurn: AgentTediDO["clearActiveTurn"];
	runHadFacetToolError: AgentTediDO["runHadFacetToolError"];
	peekPendingToolSteps: AgentTediDO["peekPendingToolSteps"];
	commitAssistantTurnImpl: AgentTediDO["commitAssistantTurnImpl"];
	broadcast: AgentTediDO["broadcast"];
	toolCallRefsForRun: AgentTediDO["toolCallRefsForRun"];
	toolExecutionEvidenceForRun: AgentTediDO["toolExecutionEvidenceForRun"];
	onLedgerMirror: AgentTediDO["onLedgerMirror"];
	runtimeAdmission: AgentTediDO["runtimeAdmission"];
	/** Tests shorten the wait for a rebuilt registry; production uses the default. */
	facetRegistryRebuildWaitMs?: number;
}

export const runtimeFacetTurns = {
	/**
	 * ASYNC VOICE NOTES + attachment surfacing for isolate bodies.
	 *
	 * The runtime has no separate media-understanding path, so an audio
	 * attachment from Tedix OS (or MCP / email) would never be transcribed. This is
	 * the BODY-side attachment entry point shared by the isolate chat paths
	 * (`streamChatTurn`, `runDurableChatTurn`). It transcribes the FIRST audio
	 * attachment via the shared `@tedix/voice/stt` helper (Azure `gpt-transcribe`
	 * preferred, Workers AI whisper fallback) and templates the transcript into
	 * the turn text using the `{{Transcript}}` convention. STT routes
	 * through authenticated BYOK on the configured gateway.
	 *
	 * Non-audio attachments resolve as model-facing content AND/OR a note:
	 *   - When the model this turn runs on declares image input in the
	 *     organization's catalog, and its residency admits images on that route,
	 *     `image/*` files are FAIL-SOFT resolved into model image content parts
	 *     (capped per-image size + total count; oversized / non-image /
	 *     over-count / unsupported mime fall back to the note). The returned
	 *     `images` are EMPTY whenever that model cannot take them, so a
	 *     text-only or audio turn is byte-for-byte unaffected.
	 *   - Everything not sent as an image part is surfaced via a compact context
	 *     note listing the file(s) so the operator and model know they arrived —
	 *     we never silently drop an attachment.
	 *
	 * Fail-soft: a transcription error runs the turn with a clear
	 * `[audio transcription failed: …]` note instead of dropping the message.
	 */
	async resolveAttachmentTurn(
		this: RuntimeFacetTurnsHost,
		userText: string,
		attachments: AudioAttachment[] | undefined,
		turn?: {
			runId: string;
			sessionKey: string;
			actingUserId?: string;
			/** The turn's own model, when it replaces the tedi's chat model. */
			modelRef?: string;
		},
	): Promise<{ content: string; images: TurnImagePart[] }> {
		const hasAudio = attachments?.some((a) => a.type === "audio");
		const hasImage = attachments?.some(
			(a) => a.type === "image" || a.mimeType.startsWith("image/"),
		);
		let imageModel: { ref: string; facts: AttachmentImageFacts } | null = null;
		if (hasImage) {
			await this.ensureModelPolicy();
			// Unreadable admission facts leave the image as a note, never a failed turn.
			const facts = await this.attachmentImageFacts().catch((error) => {
				console.warn("[isolate.do] attachment image facts unavailable", {
					error: error instanceof Error ? error.message : String(error),
				});
				return null;
			});
			const ref =
				facts &&
				attachmentImageModelRef({
					env: this.env,
					modelRef:
						turn?.modelRef ?? this.modelOverrideForSurface("chat")?.modelRef,
					facts,
					now: Date.now(),
				});
			if (facts && ref) imageModel = { ref, facts };
		}
		const resolved = await resolveVoiceMessageContent({
			env: this.env as unknown as VoiceSttEnv,
			content: userText,
			attachments,
			logContext: "isolate.do",
			billing: hasAudio
				? runtimeVoiceBilling(this.env, {
						organizationId: this.state.orgId ?? "",
						tediId: this.state.tediId!,
						userId: turn?.actingUserId,
					})
				: undefined,
			includeNonAudioAttachmentNote: true,
			resolveImages: imageModel !== null,
			gatewayMetadata: {
				orgId: this.state.orgId,
				tediId: this.state.tediId,
				source: "voice-stt",
				usage: JSON.stringify({ k: "voice_stt", u: "units", q: 1 }),
			},
		});
		// Image bytes persist only under admitted custody, which new tedis no
		// longer receive. Without it the model gets a text description instead.
		if (
			this.runtimeAdmission() !== null ||
			!resolved.images.length ||
			!imageModel
		)
			return { content: resolved.content, images: resolved.images };
		const { ref, facts } = imageModel;
		const description = await describeTurnImages(
			resolved.images,
			({ messages, images }) =>
				observerCompletion({
					env: this.env,
					beforeDispatch: this.observerBeforeDispatch(),
					// The turn's own model describes the image, so the same
					// provider and payer that run the turn see it, and billing
					// attributes the call to the turn's run.
					metadata: this.tediAigMetadata("chat:image-description", turn),
					modelRef: ref,
					modelCatalog: facts.catalog,
					messages,
					images,
					maxCompletionTokens: 1500,
				}),
		);
		return {
			content: [resolved.content.trim(), description]
				.filter(Boolean)
				.join("\n\n"),
			images: [],
		};
	},
	...facetJudgeSynthesis,
	...facetTools,
	...facetMcpPrepare,
	...facetConversationTurns,
	...facetConversationSession,
	...facetWorkflowDispatch,
	...facetWorkflowLease,
	...facetWorkflowComputer,
	...facetWorkflowTurns,
	/**
	 * Persist the assistant turn produced by the workflow + schedule all
	 * post-turn bridges (ledger mirror, brain/rationale, daily-log buffer)
	 * and broadcast the final `assistant.done` event.
	 *
	 * Idempotent — guarded by `runId`. If `commitAssistantTurn` runs twice
	 * (workflow resume after a partial failure between this checkpoint and
	 * the final `return`), the second call sees the assistant turn already
	 * in `recentTurns` and skips the side effects.
	 */
	async commitAssistantTurn(
		this: RuntimeFacetTurnsHost,
		input: {
			sessionKey: string;
			runId: string;
			traceId?: string;
			conversationId: string;
			userTs: number;
			userText: string;
			assistantText: string;
			stopReason: string;
			toolCalls: Array<{ name: string; ok: boolean }>;
			durableCodePause?: DurableCodePause;
			clientRequestId?: string;
			learningMode?: AdaptiveLearningMode;
			executionRestriction?: ChatTurnParams["executionRestriction"];
			/** Home Work Item served by this delegated turn, when present. */
			workItemId?: string;
			/**
			 * Skip the cognitive-store fan-out (brain bridge, daily narrative
			 * log, learning-conversion signal) for this commit. Set ONLY when
			 * `assistantText` is a synthetic terminal placeholder — a no-prose cron
			 * turn whose deliverable is its Code Mode tool work, not the boilerplate
			 * note. The ledger mirror (kernel-visible run lifecycle / cron success
			 * seal) and session append still run; only the memory/brain/daily-log
			 * curation surfaces — the exact stores these cognitive crons exist to
			 * tend — are spared the identical placeholder string on every fire.
			 */
			suppressMemoryEffects?: boolean;
			/** False keeps an unverified turn out of the daily log. */
			dailyLog?: boolean;
			/** Facet-reported turn token usage (null-absent), forwarded to the ledger
			 * mirror so a durable facet turn's `run.completed.tokensUsed` is not dark. */
			facetUsage?: FacetTurnUsage;
			/** Actual verifier provider/model; persisted on blind judge assistant rows. */
			modelIdentity?: TediSessionModelIdentity;
		},
	): Promise<void> {
		// keepAlive across the post-turn bridge fetches (ledger mirror + brain /
		// rationale HTTP + Workers AI observer) this step makes inside the DO, so a
		// cold DO is not idle-evicted mid-fetch (the runtime_dropped cause).
		return this.keepAliveWhile(() => this.commitAssistantTurnImpl(input));
	},
	async commitAssistantTurnImpl(
		this: RuntimeFacetTurnsHost,
		input: {
			sessionKey: string;
			runId: string;
			traceId?: string;
			conversationId: string;
			userTs: number;
			userText: string;
			assistantText: string;
			stopReason: string;
			toolCalls: Array<{ name: string; ok: boolean }>;
			durableCodePause?: DurableCodePause;
			clientRequestId?: string;
			learningMode?: AdaptiveLearningMode;
			executionRestriction?: ChatTurnParams["executionRestriction"];
			workItemId?: string;
			suppressMemoryEffects?: boolean;
			dailyLog?: boolean;
			facetUsage?: FacetTurnUsage;
			modelIdentity?: TediSessionModelIdentity;
		},
	): Promise<void> {
		await this.ensureIdentity();
		// Final durable cancel fence. Native Workflow termination is best-effort
		// with respect to an already-running DO RPC; if the facet returns after the
		// operator canceled, the tombstone must win before any assistant row,
		// `assistant.done`, or `run.completed` ledger event is materialized.
		if (await this.isWorkflowRunCanceled(input.runId)) {
			console.info(
				`[isolate.workflow] suppressed assistant settlement for canceled run ${input.runId}`,
			);
			return;
		}
		const assistantTurn: RecentTurn = {
			role: "assistant",
			content: input.assistantText,
			sessionKey: input.sessionKey,
			ts: Date.now(),
			...(input.modelIdentity ? { modelIdentity: input.modelIdentity } : {}),
		};
		const userTurn: RecentTurn = {
			role: "user",
			content: input.userText,
			sessionKey: input.sessionKey,
			ts: input.userTs,
		};
		// Stage 3: keyed idempotent commit. The assistant turn is keyed on the
		// deterministic `{runId}:2` (the workflow's stable per-turn runId), so a
		// workflow resume between this checkpoint and the final `return` re-runs as
		// a NO-OP. The returned boolean IS the dedup signal — replaces the old
		// SCAN-based `alreadyCommitted` `.some(listTurns())` check. `false` ⇒
		// already committed ⇒ skip the once-per-turn daily-log enqueue below. The
		// ledger/brain fan-out is NOT gated (its own `{runId}:{seq}` event-id /
		// content-hash dedup makes a re-queue harmless), matching prior behavior.
		const inserted = await this.sessionHarness.appendTurn(
			input.sessionKey,
			assistantTurn,
			deriveIdempotencyKey(input.runId, "assistant"),
		);

		// Broadcast the final frame to all connected WS clients.
		try {
			this.broadcast(
				JSON.stringify(
					workflowEvent(
						"assistant.done",
						{
							stream: "assistant",
							data: {
								text: input.assistantText,
								stopReason: input.stopReason,
							},
							runId: input.runId,
						},
						0,
					),
				),
			);
		} catch {
			/* no connections — fine */
		}

		// Clear MCP runtime per-turn binding.
		try {
			this.mcpRuntime?.clearTurn();
		} catch {
			/* defensive */
		}

		// Surface tag: the runId already encodes its body-neutral surface
		// (`chat` | `mcp`, or a legacy `isolate` tag on pre-rename chains). Read it
		// back VERBATIM via parseRunSurface so the mirror reconstructs the exact
		// runId — `{runId}:{seq}` event-id dedup stays stable across the rename.
		// Computed before the bridge queue too, so the bridge's trace-bundle
		// emission builds the SAME runId the mirror does.
		const origin = parseRunSurface(input.runId);
		// WS1: capture the run's tool-call refs BEFORE the ledger mirror — the
		// trace-bundle writer inside it consumes the per-run step buffer
		// (`takePendingToolSteps`), so reading after would always be empty.
		const toolCallRefs = this.toolCallRefsForRun(input.runId);
		const executionEvidence = this.toolExecutionEvidenceForRun(input.runId);
		// Publish first. The ledger mirror carries the kernel-visible run lifecycle
		// (`run.completed` is what the chat page and a delegating parent read), so
		// it runs before learning. It is called DIRECTLY (awaited): this commit is
		// a ChatTurnWorkflow RPC callback, where Agent.queue()'s fire-and-forget
		// flush does not drain before the callback returns.
		try {
			await this.onLedgerMirror({
				sessionKey: input.sessionKey,
				user: userTurn,
				assistant: assistantTurn,
				runId: input.runId,
				traceId: input.traceId,
				origin,
				stopReason: input.stopReason,
				durableCodePause: input.durableCodePause,
				...(input.facetUsage ? { facetUsage: input.facetUsage } : {}),
			});
		} catch (e) {
			logTediRuntimeFailure("tedi.runtime.workflow_ledger_mirror_failed", e);
			if (this.runtimeAdmission()) throw e;
		}
		if (inserted && !input.executionRestriction) {
			// Stage 3: trigger best-effort compaction after a genuine commit.
			await this.enqueueCompaction(input.sessionKey);
		}

		// Learning (observer model call + record writes, 5-20 s) follows the
		// published result in the background: `keepAliveWhile` holds the object
		// until it finishes, and a failure is logged without touching the settled
		// run. It runs under its own `{runId}:memory` claim, and the trace bundle
		// merges ids from whichever of mirror and bridge lands second.
		//
		// A synthetic no-prose cron commit carries no genuine assistant
		// cognition — the Code Mode tool work already wrote its own memory/skill
		// effects during the facet turn. Fanning the identical placeholder note
		// into the brain bridge, daily narrative log, and learning-conversion
		// signal on every fire would seed those curation stores with hundreds of
		// duplicate boilerplate turns (each fire has a distinct runId, so no
		// dedup fires) — polluting the exact surfaces these cognitive crons tend,
		// and inflating the learning-conversion metric with an artifact.
		if (!input.suppressMemoryEffects && !input.executionRestriction) {
			this.ctx.waitUntil(
				this.keepAliveWhile(() =>
					this.dispatchTurnMemoryEffects({
						user: userTurn,
						assistant: assistantTurn,
						runId: input.runId,
						origin,
						sessionKey: input.sessionKey,
						...(input.workItemId ? { workItemId: input.workItemId } : {}),
						toolCallRefs,
						executionEvidence,
						learningMode:
							input.learningMode ??
							adaptiveLearningModeForTurn({
								userText: input.userText,
								assistantText: input.assistantText,
							}),
						awaitBridge: true,
						dailyLog: inserted && input.dailyLog !== false,
					}),
				).catch((e) =>
					logTediRuntimeFailure("tedi.runtime.workflow_learning_failed", e),
				),
			);
		}
	},
};
