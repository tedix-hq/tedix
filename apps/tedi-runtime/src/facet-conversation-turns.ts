import { hashAnalyticsLabel } from "@tedix/api-contract/schemas/facet-turn-analytics";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { executeRuntimeAdapterTurn } from "@tedix/context-core/runtime-adapter";
import type { TediSessionModelIdentity } from "@tedix/tedi-session/session-harness";
import { billingPolicyDenialCode } from "./billing-policy-denial";
import { cloudflareRuntimeAdapter } from "./cloudflare-runtime-adapter";
import { configuredRuntimeTools } from "./configured-tool-surface";
import { ConversationFacet } from "./conversation-facet";
import { delegatedTurnAuthority } from "./delegation-authority";
import { isDurableObjectDeploymentResetError } from "./durable-object-recovery";
import {
	type ConversationFacetTurnInput,
	prepareConversationTurnConfiguration,
	prepareStreamingTurnConfiguration,
	type StreamingConversationFacetTurnInput,
	withConversationImageRefs,
} from "./facet-conversation-turn-setup";
import {
	type FacetStreamFrame,
	parseFacetStreamFrames,
} from "./facet-stream-frames";
import { describeFacetTools } from "./facet-tool-descriptors";
import type { FacetBudgetStopReason } from "./facet-turn-stop";
import { inferenceSource } from "./inference-guardrails";
import { releaseOnExit } from "./rpc-lifetime";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import { logTediFacetBudgetStop } from "./facet-budget-log";
import { logTediConversationTurnFailure } from "./facet-failure-log";
import { runtimeFailureType } from "./runtime-failure-classification";
import {
	type ConversationTurnStage,
	logTediRuntimeFailure,
} from "./runtime-failure-log";
import { settledDelegatedReply } from "./runtime-tool-guidance";
import type { FacetTurnUsage } from "./step-telemetry";
import { resolveTurnExecutionRestriction } from "./turn-execution-restriction";
import { tediLogRef } from "./turn-trigger";

const FACET_OPEN_RESET_RETRY_DELAY_MS = 250;

export const facetConversationTurns = {
	async runConversationFacetTurn(
		this: RuntimeFacetTurnsHost,
		input: ConversationFacetTurnInput,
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
			const turnConfiguration = prepareConversationTurnConfiguration(
				this,
				input,
				effectiveTools,
				executionRestriction,
			);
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
						freshHistory: input.freshHistory,
						durableSubmissionId,
						...(input.images?.length ? { images: input.images } : {}),
						...(input.imageRefs?.length ? { imageRefs: input.imageRefs } : {}),
					},
				});
			};
			const { output, receipt } = await execute().catch(async (error) => {
				if (!isDurableObjectDeploymentResetError(error)) throw error;
				if (stage === "open_facet") {
					// No turn has run yet. Give the new code time to take over
					// before acquiring a fresh stub for the same facet.
					await new Promise<void>((resolve) =>
						setTimeout(resolve, FACET_OPEN_RESET_RETRY_DELAY_MS),
					);
				} else if (!durableSubmissionId) {
					throw error;
				}
				return execute();
			});
			const { priorTurnCount, result } = output;
			console.log("[runtime-adapter] turn returned", receipt);
			firstFacetTurn = priorTurnCount === 0;
			if (result.stopReason) {
				logTediFacetBudgetStop(
					"conversation",
					result.stopReason,
					result.budgetName ?? result.stopReason,
					{
						trigger:
							input.trigger ?? (input.surface === "email" ? "email" : "caller"),
						tediRef: tediLogRef(this.state.tediId),
					},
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
				isDurableObjectDeploymentResetError(error) ||
					billingPolicyDenialCode(error) !== null
					? "warn"
					: "error",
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
		input: StreamingConversationFacetTurnInput,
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
			const originalUiMessage = withConversationImageRefs(
				input.originalUiMessage,
				imageRefs,
			);
			const turnConfiguration = prepareStreamingTurnConfiguration(
				this,
				input,
				toolDescriptors,
				source,
			);
			firstFacetTurn = (await facet.completedTurnCount()) === 0;
			const stream = await facet.streamConfiguredConversationTurn({
				configuration: turnConfiguration,
				durableSubmissionId: input.durableSubmissionId ?? input.runId,
				originalUiMessage,
				regenerationOf: input.regenerationOf,
				text: input.userText,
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
					{ trigger: "person", tediRef: tediLogRef(this.state.tediId) },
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
};
