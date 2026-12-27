import { withCoreStore } from "@tedix/db/core-store/scope";
import { assistantMessageText } from "./facet-submission-result";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { SessionMessage } from "agents/sessions";
import { canceledChatRunMessage, clearNativeRecoveryKeys } from "./pi-recovery";
import { workflowImageUri } from "./workflow-image-handoff";
import { loadTediModelFallback } from "./model-fallback";
import { attributableConversationModel } from "./turn-model-attribution";
import { TurnHeapProxy } from "./turn-heap-proxy";
import {
	resolveFacetStepCeiling,
	facetBudgetName,
	stoppedTurnNotice,
	emptyTurnModelError,
	finalReportReason,
	composeStoppedTurnText,
	CONTINUATION_WITHOUT_ANSWER,
	finalReportPrompt,
	finalReportStopFor,
	selectedModelRef,
	type FinalReportStop,
} from "./facet-turn-stop";
import {
	CONVERSATION_TURN_DEADLINE_MESSAGE,
	MODEL_TURN_FAILED_PREFIX,
} from "./runtime-error-settlement";
import { logTediFinalReportFailure } from "./pi-report-log";
import { budgetStopAllowsClosingAnswer } from "./delegation-budget";
import { isTurnTimeLimitStop } from "./turn-time-limit";
import type { ConversationFacet } from "./conversation-facet";
import type {
	ConfiguredConversationTurn,
	PendingFacetSubmission,
} from "./conversation-facet-configuration";
import type { ConversationFacetTurnResult } from "./conversation-facet-state";
import {
	PENDING_SUBMISSION_KEY,
	readCompletedSubmission,
	readPendingSubmission,
	submissionResultKey,
	waitForSteeredSubmission,
	type CompletedFacetSubmission,
} from "./conversation-facet-submission-queue";
import { configureConversationTurn } from "./conversation-facet-turn-setup";

export const conversationSubmissions = {
	async runConfiguredConversationTurn(
		this: ConversationFacet,
		input: ConfiguredConversationTurn,
		deadlineAt?: number,
	): Promise<CompletedFacetSubmission> {
		// Use the parent's absolute deadline outside immutable submission input.
		// A durable replay therefore keeps the identity it was first admitted with.
		const remaining = (deadlineAt ?? Infinity) - Date.now();
		if (remaining <= 0) throw new Error(CONVERSATION_TURN_DEADLINE_MESSAGE);
		const deadline =
			deadlineAt === undefined ? undefined : new AbortController();
		const timer =
			deadline &&
			setTimeout(
				() => deadline.abort(new Error(CONVERSATION_TURN_DEADLINE_MESSAGE)),
				remaining,
			);
		try {
			return await withCoreStore(
				this["env"],
				() =>
					this["configuredTurnGate"].run(() =>
						this["executeConfiguredTurn"](input, undefined, deadline?.signal),
					),
				(promise) => this["ctx"].waitUntil(promise),
			);
		} finally {
			clearTimeout(timer);
		}
	},

	async executeConfiguredTurn(
		this: ConversationFacet,
		input: ConfiguredConversationTurn,
		onReady?: (submissionId: string) => Promise<void>,
		signal?: AbortSignal,
	): Promise<CompletedFacetSubmission> {
		signal?.throwIfAborted();
		if (input.images?.length && input.durableSubmissionId)
			throw new Error("Durable image turns require private imageRefs");
		const id = input.durableSubmissionId ?? crypto.randomUUID();
		await this["acceptFacetRuntimeTurn"]({
			runId: input.configuration.runId,
			sessionKey: input.configuration.sessionKey,
			configuration: input.configuration,
			input,
			operationId: id,
		});
		this["readmitToolRegistry"]();
		await this["recoverPendingSubmission"](id, signal);
		signal?.throwIfAborted();
		const previous = await readCompletedSubmission(this["ctx"].storage, id);
		if (previous) return previous;
		if (!(await this.waitUntilStable({ timeout: 30000 })))
			throw new Error("Pi turn configuration is waiting on unfinished work");
		if (input.regenerationOf)
			await this.forkForRegeneration(input.regenerationOf);
		const prior = await configureConversationTurn.call(
			this,
			input.configuration,
		);
		// Clearing a fresh session invokes Pi settings, which need the turn's model.
		if (!input.regenerationOf && input.freshHistory)
			await this.session.clearMessages();
		this["heapProxy"] = new TurnHeapProxy();
		const text = input.text;
		this["setState"]({ ...this.state, imageRefs: input.imageRefs ?? [] });
		const pending: PendingFacetSubmission = {
			originalUiMessage: input.originalUiMessage,
			configuration: input.configuration,
			submissionId: id,
			priorTurnCount: prior,
			turnInput: { text, imageRefs: input.imageRefs, images: input.images },
		};
		const replaced = await readPendingSubmission(this["ctx"].storage);
		this["ctx"].storage.transactionSync(() => {
			// A later turn replaces a sealed or canceled run's pending submission.
			if (
				replaced &&
				replaced.configuration.runId !== pending.configuration.runId
			) {
				clearNativeRecoveryKeys(
					this["ctx"].storage.kv,
					replaced.configuration.runId,
				);
				this["ctx"].storage.kv.delete(
					`run-steering:${replaced.configuration.runId}`,
				);
			}
			this["ctx"].storage.kv.put(PENDING_SUBMISSION_KEY, pending);
		});
		await onReady?.(id);
		const result = await this["runSubmittedConversationTurn"](pending, signal);
		return { priorTurnCount: prior, result };
	},

	async recoverPendingSubmission(
		this: ConversationFacet,
		submissionId: string,
		signal?: AbortSignal,
	): Promise<void> {
		const pending = await readPendingSubmission(this["ctx"].storage);
		if (!pending) return;
		if (pending.deadlineExceeded) {
			if (pending.submissionId === submissionId)
				throw new Error(CONVERSATION_TURN_DEADLINE_MESSAGE);
			return;
		}
		await this["assertFacetRuntimeDispatch"]();
		if (this.state.runId !== pending.configuration.runId)
			throw new Error(
				"Pending Pi submission lost its original run configuration",
			);
		try {
			await this["runSubmittedConversationTurn"](
				pending,
				pending.submissionId === submissionId ? signal : undefined,
			);
		} catch (error) {
			// A sealed failure stays pending and already failed its own run. Only a
			// re-drive of that submission re-reads it; a later turn replaces it.
			// A canceled run is never recovered, so a later turn replaces it too.
			if (
				pending.submissionId === submissionId ||
				!(error instanceof Error) ||
				!(
					error.message.startsWith(MODEL_TURN_FAILED_PREFIX) ||
					error.message === canceledChatRunMessage(pending.configuration.runId)
				)
			)
				throw error;
		}
	},

	/**
	 * A model that stopped with no answer is treated like an unavailable one:
	 * the continuation runs on the next model of the configured fallback
	 * ladder. Seen live: the Auto Router's pick ended app-edit turns twice in a
	 * row with output tokens but no text. No ladder entry keeps the model.
	 */
	async continuationModelRef(
		this: ConversationFacet,
		primaryRef: string,
	): Promise<string | undefined> {
		// The same policies that disable availability fallback pin this model.
		if (
			this.state.adaptiveRouting?.reproducibility === "fixed-model-required" ||
			this.state.adaptiveRouting?.sovereignty === "residency-bound"
		)
			return undefined;
		try {
			const policy = await loadTediModelFallback(
				this["env"],
				this.state.aigMetadata?.tediId,
				this.state.modelCatalog,
				this.state.aigMetadata?.orgId,
			);
			return policy.ladder[primaryRef]?.[0];
		} catch (error) {
			console.warn({
				event: "tedix.pi.continuation_model_unavailable",
				exception: exceptionTopology(error),
			});
			return undefined;
		}
	},

	async runSubmittedConversationTurn(
		this: ConversationFacet,
		pending: PendingFacetSubmission,
		signal?: AbortSignal,
	): Promise<ConversationFacetTurnResult> {
		let stopping: Promise<void> | undefined;
		const onDeadline = () => {
			const current = this["ctx"].storage.kv.get<PendingFacetSubmission>(
				PENDING_SUBMISSION_KEY,
			);
			if (current?.submissionId !== pending.submissionId) return;
			this["ctx"].storage.kv.put(PENDING_SUBMISSION_KEY, {
				...current,
				deadlineExceeded: true,
			});
			stopping = this.stopConversationTurn(pending.configuration.runId).catch(
				(error) => {
					console.warn({
						event: "tedi.facet.conversation_deadline_stop_failed",
						exception: exceptionTopology(error),
					});
				},
			);
		};
		signal?.addEventListener("abort", onDeadline, { once: true });
		try {
			if (signal?.aborted) onDeadline();
			signal?.throwIfAborted();
			return await conversationSubmissions.settleSubmittedTurn.call(
				this,
				pending,
				signal,
			);
		} finally {
			signal?.removeEventListener("abort", onDeadline);
			await stopping;
		}
	},

	async settleSubmittedTurn(
		this: ConversationFacet,
		pending: PendingFacetSubmission,
		signal?: AbortSignal,
	): Promise<ConversationFacetTurnResult> {
		const at = Date.now();
		const id = pending.submissionId;
		const message: SessionMessage = {
			id: `${id}:user`,
			role: "user",
			parts: [
				{ type: "text", text: pending.turnInput.text },
				...(pending.turnInput.images ?? []).map((image) => ({
					type: "file",
					mediaType: image.mediaType,
					filename: image.fileName,
					url:
						image.kind === "url"
							? image.data
							: `data:${image.mediaType};base64,${image.data}`,
				})),
				...(pending.turnInput.imageRefs ?? []).map((ref) => ({
					type: "file",
					mediaType: ref.mediaType,
					filename: ref.fileName,
					url: workflowImageUri(ref),
				})),
			],
		};
		if (pending.originalUiMessage)
			await this.registerOriginalUiMessage(id, pending.originalUiMessage);
		await this.submitMessages([message], { submissionId: id, signal });
		const terminal = await waitForSteeredSubmission(
			this,
			this["runSteering"],
			pending.configuration.runId,
			id,
		);
		signal?.throwIfAborted();
		await this["checkDelegationBudget"]();
		const delegatedStop = this.state.budgetStop?.kind === "delegation_budget";
		// Pi already spent its own retries, and a re-drive reuses this submission
		// id, so it can only re-read the same failure. Seal it with the reason.
		if (terminal.status === "failed" && !delegatedStop) {
			await this["runSteering"].clear(pending.configuration.runId);
			throw new Error(
				`${MODEL_TURN_FAILED_PREFIX}${terminal.error ?? "no reason recorded"}`,
			);
		}
		if (!terminal.messageId && !delegatedStop)
			throw new Error("Native Pi submission has no owned answer");
		const owned = terminal.messageId
			? await this.session.getMessage(terminal.messageId)
			: null;
		if ((owned && owned.role !== "assistant") || (!owned && !delegatedStop))
			throw new Error("Native Pi answer ownership mismatch");
		await this["accounting"].begin(pending.configuration.runId);
		await this["accounting"].assertComplete({
			recoverInterrupted: Boolean(owned),
		});
		const text = assistantMessageText(owned?.parts ?? []);
		const approvalNotice = this.state.approvalNotice;
		const ceiling = resolveFacetStepCeiling(this.state.maxSteps);
		const checkpoint = await this["accounting"].inspect(
			pending.configuration.runId,
		);
		const rounds = checkpoint.attempts.filter(
			(attempt) => attempt.phase !== "prepared",
		).length;
		if (!this.state.budgetStop && ceiling !== null && rounds >= ceiling)
			this["setState"]({
				...this.state,
				budgetStop: {
					kind: "step_ceiling",
					reason: `per-turn provider-call ceiling reached (${rounds}/${ceiling} steps)`,
				},
				recoveryBlockedRunId: this.state.runId,
			});
		await this["checkDelegationBudget"]();
		const ownsFinalAnswer =
			text.trim().length > 0 &&
			this.state.lastToolsOffAnswer?.runId === pending.configuration.runId &&
			this.state.lastToolsOffAnswer.textSha256 === (await sha256Hex(text));
		// The answer was complete before the time ran out: nothing was cut off.
		const stop =
			approvalNotice ||
			(ownsFinalAnswer && isTurnTimeLimitStop(this.state.budgetStop?.reason))
				? null
				: this.state.budgetStop;
		const modelError = emptyTurnModelError({
			assistantText: text,
			lastModelError: this.state.lastModelError,
		});
		if (modelError && stop?.kind !== "delegation_budget")
			throw new Error(modelError);
		let report = "";
		const alreadyFinal = stop?.kind === "step_ceiling" && ownsFinalAnswer;
		const reportReason = approvalNotice
			? null
			: finalReportReason({
					stopReason: alreadyFinal ? null : (stop?.reason ?? null),
					assistantText: text,
				});
		if (alreadyFinal)
			console.info({
				event: "tedix.pi.final_report_reused",
				reason: "step_ceiling",
			});
		if (
			reportReason &&
			(stop?.kind !== "delegation_budget" ||
				budgetStopAllowsClosingAnswer(stop.reason))
		) {
			const finalReportStop: FinalReportStop = finalReportStopFor({
				reason: reportReason,
				stopped: Boolean(stop),
				ceiling,
			});
			if (finalReportStop.continueWithTools && this["selected"]) {
				const nextModelRef = await this["continuationModelRef"](
					selectedModelRef(this["selected"].identity),
				);
				if (nextModelRef) finalReportStop.modelRef = nextModelRef;
			}
			this["setState"]({ ...this.state, finalReportStop });
			const reportId = `${id}:final-report`;
			await this.submitMessages(
				[
					{
						id: `${reportId}:user`,
						role: "user",
						parts: [{ type: "text", text: finalReportPrompt(finalReportStop) }],
					},
				],
				{ submissionId: reportId, signal },
			);
			const settledReport = await waitForSteeredSubmission(
				this,
				this["runSteering"],
				pending.configuration.runId,
				reportId,
				terminal.submissionId,
			);
			signal?.throwIfAborted();
			if (settledReport.status === "completed" && settledReport.messageId) {
				const answer = await this.session.getMessage(settledReport.messageId);
				report = assistantMessageText(answer?.parts ?? []);
			} else
				logTediFinalReportFailure(settledReport.status, settledReport.error);
			if (finalReportStop.continueWithTools) {
				console.info({
					event: "tedix.pi.empty_answer_continued",
					answered: Boolean(report.trim()),
					model: finalReportStop.modelRef ?? "unchanged",
				});
				if (!report.trim()) report = CONTINUATION_WITHOUT_ANSWER;
			}
			await this["accounting"].assertComplete();
			this["setState"]({ ...this.state, finalReportStop: null });
		}
		const budgetName = stop ? facetBudgetName(stop) : null;
		const assistantText = composeStoppedTurnText({
			assistantText: text,
			finalReport: report,
			notice:
				approvalNotice ??
				(stop && budgetName
					? stoppedTurnNotice(stop.reason, budgetName)
					: null),
		});
		const reportError = emptyTurnModelError({
			assistantText,
			lastModelError: this.state.lastModelError,
		});
		if (reportError) throw new Error(reportError);
		const usage = await this["accounting"].usage();
		const modelIdentity = attributableConversationModel({
			selectedModels: this.state.selectedTurnModels ?? [],
			hasFreshText: !!(approvalNotice ? text : assistantText),
			stopped: !!(stop || approvalNotice),
		});
		const result: ConversationFacetTurnResult = {
			assistantText,
			...(modelIdentity ? { modelIdentity } : {}),
			requestId: id,
			turnCount: pending.priorTurnCount + 1,
			turnMs: Date.now() - at,
			...(usage.totalTokens == null ? {} : { usage }),
			...(stop && budgetName ? { stopReason: stop.kind, budgetName } : {}),
		};
		signal?.throwIfAborted();
		this["ctx"].storage.transactionSync(() => {
			this["ctx"].storage.kv.put(submissionResultKey(id), {
				priorTurnCount: pending.priorTurnCount,
				result,
			});
			this["setState"]({
				...this.state,
				turnCount: Math.max(this.state.turnCount, result.turnCount),
			});
			this["ctx"].storage.kv.delete(PENDING_SUBMISSION_KEY);
			clearNativeRecoveryKeys(
				this["ctx"].storage.kv,
				pending.configuration.runId,
			);
			this["ctx"].storage.kv.delete(
				`run-steering:${pending.configuration.runId}`,
			);
		});
		await this["completeFacetRuntimeTurn"](pending.configuration.runId, id, {
			result,
			parentRunId: pending.configuration.runId,
			accounting: await this["accounting"].inspect(pending.configuration.runId),
		});
		return result;
	},
};
