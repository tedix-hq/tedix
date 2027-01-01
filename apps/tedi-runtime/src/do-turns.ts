import { AgentTediDOHostMethods } from "./do-host-methods";
import { refusedApprovalKey } from "./runtime-memory-effect-plan";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import {
	type EvaluationOutcome,
	type EvaluationDispatchEvidence,
} from "./evaluation-evidence";
import {
	recordEvaluationContext,
	recordEvaluationModelReceipt,
	type EvaluationRecordingHost,
} from "./evaluation-recording";
import { runtimeFacetTurns } from "./runtime-facet-turns";
import { runtimeParentTurns } from "./runtime-parent-turns";
import { runtimeWorkflow } from "./runtime-workflow";
import { runtimeWorkflowDispatch } from "./runtime-workflow-dispatch";
import { runtimeWorkflowFanout } from "./runtime-workflow-fanout";
import { runtimeWorkflowImages } from "./runtime-workflow-images";
import {
	buildWorkflowRetryEvent,
	workflowRetryIdentity,
} from "./do-turn-dispatch";
import type {
	PiStepReceipt,
	PiStepReservation,
} from "./pi-provider-accounting";
import type {
	FacetWorkflowTurnInput,
	FacetWorkflowTurnResult,
} from "./chat-turn-input";
import { type WorkflowDispatchContext } from "./workflow-start-watchdog";

/** Turn admission, accounting, and workflow callbacks on the parent Durable Object. */
export abstract class AgentTediDOTurns extends AgentTediDOHostMethods {
	async reservePiStep(input: PiStepReservation) {
		return withCoreStore(
			this.env,
			() =>
				runtimeParentTurns.reservePiStep.call(this.parentTurnsHost(), input),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async recordPiStep(input: PiStepReceipt) {
		return withCoreStore(
			this.env,
			() => runtimeParentTurns.recordPiStep.call(this.parentTurnsHost(), input),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	/** A model switch requires a confirmed ledger write, including when the outbox is full. */
	async recordModelFallback(
		input: Parameters<typeof runtimeFacetTurns.recordModelFallback>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.recordModelFallback.call(
					this.facetTurnsHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	getSystemPrompt(): string {
		return runtimeParentTurns.getSystemPrompt.call(this.parentTurnsHost());
	}

	async assertChatTurnActive(runId: string | null | undefined): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeParentTurns.assertChatTurnActive.call(
					this.parentTurnsHost(),
					runId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async getFacetAdmissionCustody(
		input: Parameters<typeof runtimeParentTurns.getFacetAdmissionCustody>[0],
	) {
		return withCoreStore(
			this.env,
			() =>
				runtimeParentTurns.getFacetAdmissionCustody.call(
					this.parentTurnsHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async canRecoverChatTurn(runId: string): Promise<boolean> {
		return withCoreStore(
			this.env,
			() =>
				runtimeParentTurns.canRecoverChatTurn.call(
					this.parentTurnsHost(),
					runId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async recordEvaluationContext(
		input: EvaluationDispatchEvidence,
	): Promise<void> {
		return withCoreStore(
			this.env,
			() => recordEvaluationContext(this.evaluationRecordingHost(), input),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async recordEvaluationModelReceipt(input: EvaluationOutcome): Promise<void> {
		return withCoreStore(
			this.env,
			() => recordEvaluationModelReceipt(this.evaluationRecordingHost(), input),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	private evaluationRecordingHost(): EvaluationRecordingHost {
		return {
			env: this.env,
			state: this.state,
			storage: this.ctx.storage,
			assertChatTurnActive: (runId) => this.assertChatTurnActive(runId),
			getPlatformClient: () => this.getPlatformClient(),
		};
	}

	async recordFacetModelStep(
		input: Parameters<typeof runtimeParentTurns.recordFacetModelStep>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeParentTurns.recordFacetModelStep.call(
					this.parentTurnsHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async enrollFacetDispatchRun(runId: string): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.enrollFacetDispatchRun.call(
					this.facetTurnsHost(),
					runId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async reconcileFacetToolEffect(runId: string, toolCallId: string) {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.reconcileFacetToolEffect.call(
					this.facetTurnsHost(),
					runId,
					toolCallId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async executeFacetTool(
		input: Parameters<typeof runtimeFacetTurns.executeFacetTool>[0],
	): Promise<unknown> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.executeFacetTool.call(this.facetTurnsHost(), input),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async noteRefusedApproval(runId: string): Promise<void> {
		await this.ctx.storage.put(refusedApprovalKey(runId), true);
	}

	async facetToolApprovalDecision(
		input: Parameters<typeof runtimeFacetTurns.facetToolApprovalDecision>[0],
	): Promise<{ autoApprove: boolean; critical: boolean }> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.facetToolApprovalDecision.call(
					this.facetTurnsHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	// The workflow no longer drives a bespoke per-round loop (`prepareChatContext` / `runLlmRound` /
	// `executeWorkflowTool` are RETIRED). The durable path now has exactly two
	// DO-side RPC callbacks:
	//   - `runFacetWorkflowTurn` — the whole turn (context assembly, the
	//     conversation-facet `chat()` loop with parent-owned tools, settlement
	//     via `commitAssistantTurn`) as one idempotent step body.
	//   - `commitAssistantTurn` — settlement, shared with the facet turn above.
	// Both MUST stay public (RPC) and idempotent (every `step.do()` body may
	// re-run across resume attempts; writes dedupe by deterministic id:
	// `{runId}:0` user append, `{runId}:2` assistant commit, `{runId}:{seq}`
	// ledger events, content-hash brain bridge).
	async runFacetWorkflowTurn(
		input: FacetWorkflowTurnInput,
	): Promise<FacetWorkflowTurnResult> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.runFacetWorkflowTurn.call(
					this.facetTurnsHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async onDelegatedWorkLeaseRenewal(
		input: Parameters<typeof runtimeFacetTurns.onDelegatedWorkLeaseRenewal>[0],
		schedule?: Parameters<
			typeof runtimeFacetTurns.onDelegatedWorkLeaseRenewal
		>[1],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.onDelegatedWorkLeaseRenewal.call(
					this.facetTurnsHost(),
					input,
					schedule,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async readFacetComputerExecutions(
		input: FacetWorkflowTurnInput & { executionIds: string[] },
	): Promise<{ ready: boolean; retryAfterSeconds: number }> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.readFacetComputerExecutions.call(
					this.facetTurnsHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async commitAssistantTurn(
		input: Parameters<typeof runtimeFacetTurns.commitAssistantTurn>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.commitAssistantTurn.call(
					this.facetTurnsHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	override async onWorkflowComplete(
		workflowName: string,
		workflowId: string,
		result?: unknown,
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeWorkflow.onWorkflowComplete.call(
					this.workflowHost(),
					workflowName,
					workflowId,
					result,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	override async onWorkflowError(
		workflowName: string,
		workflowId: string,
		error: string,
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeWorkflow.onWorkflowError.call(
					this.workflowHost(),
					workflowName,
					workflowId,
					error,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	/**
	 * Reconcile an SDK error callback or recurring lease observation against native
	 * Workflow status. Nonterminal and lookup-failure states retain all Tedix
	 * context; they never manufacture a failed run or cron-health result.
	 */
	async reconcileChatWorkflowTerminal(
		input: Parameters<typeof runtimeWorkflow.reconcileChatWorkflowTerminal>[0],
	): Promise<boolean> {
		return withCoreStore(
			this.env,
			() =>
				runtimeWorkflow.reconcileChatWorkflowTerminal.call(
					this.workflowHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	/**
	 * Tell the platform orphan sweep that a pending retry still owns this run.
	 * Fail-soft: a lost marker only leaves the existing activity window.
	 */
	private async recordWorkflowRetryOwnership(
		context: WorkflowDispatchContext,
		payload: Record<string, unknown>,
	): Promise<void> {
		try {
			await this.ensureIdentity();
			const identity = workflowRetryIdentity(this.state);
			if (!identity) return;
			const platform = await this.getPlatformClient();
			if (!platform) return;
			await platform.recordRuntimeEvent(
				buildWorkflowRetryEvent({
					...identity,
					id: crypto.randomUUID(),
					context,
					payload,
					createdAt: new Date().toISOString(),
				}),
			);
		} catch (error) {
			console.warn(
				`[isolate.workflow] retry ownership marker failed run=${context.runId}`,
				{ exception: exceptionTopology(error) },
			);
		}
	}

	async markChatWorkflowStarted(
		workflowInstanceId: string,
		runId: string,
	): Promise<boolean> {
		return withCoreStore(
			this.env,
			() =>
				runtimeWorkflowDispatch.markChatWorkflowStarted.call(
					this.workflowHost(),
					workflowInstanceId,
					runId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async reconcileChatWorkflowStart(
		input: Parameters<
			typeof runtimeWorkflowDispatch.reconcileChatWorkflowStart
		>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeWorkflowDispatch.reconcileChatWorkflowStart.call(
					this.workflowHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async cleanupChatWorkflowImages(
		input: Parameters<
			typeof runtimeWorkflowImages.cleanupChatWorkflowImages
		>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeWorkflowImages.cleanupChatWorkflowImages.call(
					this.workflowHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async dispatchIndependentWorkItem(
		item: Parameters<
			typeof runtimeWorkflowFanout.dispatchIndependentWorkItem
		>[0],
	): Promise<{
		dispatched: boolean;
		childRunId?: string;
		sessionKey?: string;
	}> {
		return withCoreStore(
			this.env,
			() =>
				runtimeWorkflowFanout.dispatchIndependentWorkItem.call(
					this.workflowHost(),
					item,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async onLedgerMirror(
		payload: Parameters<typeof runtimeParentTurns.onLedgerMirror>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeParentTurns.onLedgerMirror.call(this.parentTurnsHost(), payload),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async redriveLedgerOutbox(): Promise<void> {
		return withCoreStore(
			this.env,
			() => runtimeParentTurns.redriveLedgerOutbox.call(this.parentTurnsHost()),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
}
