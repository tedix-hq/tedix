import {
	buildDanglingTurnAnalyticsDataPoint,
	hashAnalyticsLabel,
} from "@tedix/api-contract/schemas/facet-turn-analytics";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import type { CallerTrustTier } from "@tedix/mcp-shared/auth/caller-trust";
import type { TediSessionModelIdentity } from "@tedix/tedi-session/session-harness";
import { deriveIdempotencyKey } from "@tedix/tedi-session/session-turns";
import type { AudioAttachment } from "@tedix/voice/stt";
import {
	type AdaptiveLearningMode,
	adaptiveLearningModeForTurn,
} from "./adaptive-learning";
import type { RecentTurn } from "./bridge-turn-input";
import type { ChatTurnParams } from "./chat-turn-input";
import {
	findDanglingUserTurnAgeMs,
	isDuplicateWorkflowInstanceError,
	recordQueuedChatTurn,
	settledChatTurnReceipt,
} from "./durable-messages-send";
import {
	evaluationSessionKey,
	type EvaluationAdmission,
} from "./evaluation-context";
import { buildRunId, buildWorkflowInstanceId } from "./ledger-turn-identity";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import {
	assertOriginalExecutionRestriction,
	resolveTurnExecutionRestriction,
} from "./turn-execution-restriction";

export const facetConversationSession = {
	/**
	 * Dangling-turn telemetry: before this turn appends its user message, check
	 * whether this session's latest stored message is an old user row.
	 * This is a diagnostic correlation, not canonical evidence that a D1 run
	 * lacks a terminal. Log-only, fail-soft, and never a settlement/watchdog gate.
	 */
	logDanglingTurnIfAny(
		this: RuntimeFacetTurnsHost,
		sessionKey: string,
		surface: string,
	): void {
		try {
			const last = this.sessionRepo.latestMessageHeader(sessionKey);
			if (last?.role !== "user") return;
			const ageMs = findDanglingUserTurnAgeMs(
				[{ role: last.role, ts: last.ts }],
				Date.now(),
			);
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
			evaluation?: EvaluationAdmission;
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
