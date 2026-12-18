import { withCoreStore } from "@tedix/db/core-store/scope";
import { resolveTurnExecutionRestriction } from "./turn-execution-restriction";
import { getModelCatalogConfig } from "@tedix/db/queries/model-catalog";
import { ModelCatalogConfigSchema } from "@tedix/api-contract/schemas/model-catalog-config";
import { assistantMessageText } from "./facet-submission-result";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { SessionMessage } from "agents/sessions";
import { canceledChatRunMessage, clearNativeRecoveryKeys } from "./pi-recovery";
import { configureFacetGeneration } from "./facet-generation-settings";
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
import { promptCacheKey } from "./prompt-cache";
import { MODEL_TURN_FAILED_PREFIX } from "./runtime-error-settlement";
import { logTediFinalReportFailure } from "./runtime-failure-log";
import {
	DelegationBudgetGate,
	isDelegatedToolCallBudgetStop,
} from "./delegation-budget";
import type { ConversationFacet } from "./conversation-facet";
import {
	conversationStableSystemPrefix,
	type ConfiguredConversationTurn,
	type ConversationTurnConfiguration,
	type PendingFacetSubmission,
} from "./conversation-facet-configuration";
import type { ConversationFacetTurnResult } from "./conversation-facet-state";

export const conversationSubmissions = {
	async runningTurnOperation(this: ConversationFacet, submissionId: string) {
		const session = await this.nativePiSession();
		return (await this.piHarness.pending({ session: session.id })).find(
			(item) =>
				item.status === "running" &&
				(item.operationId === submissionId ||
					item.operationId === `${submissionId}:final-report` ||
					item.operationId.startsWith(`${submissionId}:steer:`)),
		)?.operationId;
	},

	async waitForSteeredSubmission(
		this: ConversationFacet,
		runId: string,
		submissionId: string,
		previousSteering?: string,
	) {
		let result = await this.waitForSubmission(submissionId);
		// If the model finished without tools, Pi places the queued input
		// after its answer. Keep waiting for that input under this chat turn.
		while (result.status === "completed") {
			const next = await this["runSteering"].latestPlacedOperation(runId);
			if (!next || next === previousSteering || next === result.submissionId)
				break;
			result = await this.waitForSubmission(next);
		}
		return result;
	},

	async configureConversationTurn(
		this: ConversationFacet,
		input: ConversationTurnConfiguration,
	): Promise<number> {
		const executionRestriction = resolveTurnExecutionRestriction(
			input.executionRestriction ?? undefined,
			input,
		);
		if (executionRestriction && input.toolDescriptors.length)
			throw new Error("Restricted turn cannot register tools");
		if (
			this.state.runId === input.runId &&
			JSON.stringify(this.state.executionRestriction ?? null) !==
				JSON.stringify(executionRestriction ?? null)
		)
			throw new Error("Original conversation execution restriction changed");
		const modelCatalog =
			this.state.runId === input.runId && this.state.modelCatalog
				? ModelCatalogConfigSchema.parse(this.state.modelCatalog)
				: await import("@tedix/db/core-store/scope").then(
						({ withCoreStore, coreDb }) =>
							withCoreStore(this["env"], () =>
								getModelCatalogConfig(
									coreDb(this["env"]),
									input.aigMetadata.orgId ?? null,
								),
							),
					);
		const prior = this.state.turnCount;
		const gate = new DelegationBudgetGate(this["ctx"].storage);
		await gate.enroll(input.runId, input.delegationBudget);
		const retainedBudget = await gate.inspect(input.runId);
		if (retainedBudget)
			input = {
				...input,
				delegationBudget: {
					maxToolCalls: retainedBudget.maxToolCalls,
					maxTokens: retainedBudget.maxTokens,
					maxUsd: retainedBudget.maxUsd,
					deadlineAt: retainedBudget.deadlineAt,
				},
			};
		if (
			this.state.runId === input.runId &&
			JSON.stringify(this.state.turnMetadata ?? null) !==
				JSON.stringify(input.turnMetadata ?? null)
		)
			throw new Error(
				"Authenticated Pi turn metadata changed for an existing run",
			);
		await this["accounting"].enrollDispatch(input.runId, async () => {
			await (await this["parent"]()).enrollFacetDispatchRun(input.runId);
		});
		const stableSystemPrefix = conversationStableSystemPrefix(input);
		const cacheIdentity =
			stableSystemPrefix &&
			input.promptCacheSurface &&
			input.aigMetadata.orgId &&
			input.aigMetadata.tediId
				? {
						orgId: input.aigMetadata.orgId,
						tediId: input.aigMetadata.tediId,
						surface: input.promptCacheSurface,
						stableSystemPrefix,
					}
				: null;
		this["setState"]({
			...this.state,
			...input,
			modelCatalog,
			stableSystemPrefix,
			promptCacheKey: cacheIdentity
				? await promptCacheKey(cacheIdentity)
				: null,
			adaptiveRouting: input.adaptiveRouting ?? null,
			observerModelRef: input.observerModelRef ?? null,
			observerDeployment: input.observerDeployment ?? null,
			turnMetadata: input.turnMetadata ?? null,
			executionRestriction: executionRestriction ?? null,
			generation: configureFacetGeneration(this.state, input),
			toolRegistryUnavailableRunId: null,
			budgetStop: null,
			finalReportStop: null,
			lastModelError: null,
			lastToolsOffAnswer: null,
			selectedTurnModels: [],
			imageRefs: [],
		});
		await this["accounting"].begin(input.runId);
		await this.configurePiTurn();
		return prior;
	},

	async runConfiguredConversationTurn(
		this: ConversationFacet,
		input: ConfiguredConversationTurn,
	): Promise<{ priorTurnCount: number; result: ConversationFacetTurnResult }> {
		return withCoreStore(
			this["env"],
			() =>
				this["configuredTurnGate"].run(() =>
					this["executeConfiguredTurn"](input),
				),
			(promise) => this["ctx"].waitUntil(promise),
		);
	},

	async executeConfiguredTurn(
		this: ConversationFacet,
		input: ConfiguredConversationTurn,
		onReady?: (submissionId: string) => Promise<void>,
	): Promise<{ priorTurnCount: number; result: ConversationFacetTurnResult }> {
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
		await this["recoverPendingSubmission"](id);
		const previous = await this["ctx"].storage.get<{
			priorTurnCount: number;
			result: ConversationFacetTurnResult;
		}>(`facet-submission-result:${id}`);
		if (previous) return previous;
		if (!(await this.waitUntilStable({ timeout: 30000 })))
			throw new Error("Pi turn configuration is waiting on unfinished work");
		if (input.regenerationOf)
			await this.forkForRegeneration(input.regenerationOf);
		const prior = await this["configureConversationTurn"](input.configuration);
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
		const replaced = await this["ctx"].storage.get<PendingFacetSubmission>(
			"pi-facet-pending-submission",
		);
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
			this["ctx"].storage.kv.put("pi-facet-pending-submission", pending);
		});
		await onReady?.(id);
		const result = await this["runSubmittedConversationTurn"](pending);
		return { priorTurnCount: prior, result };
	},

	async recoverPendingSubmission(
		this: ConversationFacet,
		submissionId: string,
	): Promise<void> {
		const pending = await this["ctx"].storage.get<PendingFacetSubmission>(
			"pi-facet-pending-submission",
		);
		if (!pending) return;
		await this["assertFacetRuntimeDispatch"]();
		if (this.state.runId !== pending.configuration.runId)
			throw new Error(
				"Pending Pi submission lost its original run configuration",
			);
		try {
			await this["runSubmittedConversationTurn"](pending);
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
		await this.submitMessages([message], { submissionId: id });
		const terminal = await this["waitForSteeredSubmission"](
			pending.configuration.runId,
			id,
		);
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
		const stop = this.state.budgetStop;
		const modelError = emptyTurnModelError({
			assistantText: text,
			lastModelError: this.state.lastModelError,
		});
		if (modelError && stop?.kind !== "delegation_budget")
			throw new Error(modelError);
		let report = "";
		const alreadyFinal =
			stop?.kind === "step_ceiling" &&
			text.trim().length > 0 &&
			this.state.lastToolsOffAnswer?.runId === pending.configuration.runId &&
			this.state.lastToolsOffAnswer.textSha256 === (await sha256Hex(text));
		const reportReason = finalReportReason({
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
				isDelegatedToolCallBudgetStop(stop.reason))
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
				{ submissionId: reportId },
			);
			const settledReport = await this["waitForSteeredSubmission"](
				pending.configuration.runId,
				reportId,
				terminal.submissionId,
			);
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
				stop && budgetName ? stoppedTurnNotice(stop.reason, budgetName) : null,
		});
		const reportError = emptyTurnModelError({
			assistantText,
			lastModelError: this.state.lastModelError,
		});
		if (reportError) throw new Error(reportError);
		const usage = await this["accounting"].usage();
		const modelIdentity = attributableConversationModel({
			selectedModels: this.state.selectedTurnModels ?? [],
			hasFreshText: !!assistantText,
			stopped: !!stop,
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
		this["ctx"].storage.transactionSync(() => {
			this["ctx"].storage.kv.put(`facet-submission-result:${id}`, {
				priorTurnCount: pending.priorTurnCount,
				result,
			});
			this["setState"]({
				...this.state,
				turnCount: Math.max(this.state.turnCount, result.turnCount),
			});
			this["ctx"].storage.kv.delete("pi-facet-pending-submission");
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
