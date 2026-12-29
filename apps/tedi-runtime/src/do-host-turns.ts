import { AgentTediDOToolMethods } from "./do-host-tools";
import { runtimeFacetTurns } from "./runtime-facet-turns";
import { runtimeMemory } from "./runtime-memory";
import { runtimeParentTurns } from "./runtime-parent-turns";
import { runtimeWorkflow } from "./runtime-workflow";
import { runtimeWorkflowDispatch } from "./runtime-workflow-dispatch";
import { runtimeWorkflowFanout } from "./runtime-workflow-fanout";
import { runtimeWorkflowImages } from "./runtime-workflow-images";
import { RuntimeAdmissionDO } from "./runtime-admission-do";
import { WorkflowImageCleanup } from "./workflow-image-cleanup";
import { type WorkflowImageRef } from "./workflow-image-handoff";
import type {
	ChatTurnParams,
	FacetWorkflowTurnInput,
	FacetWorkflowTurnResult,
} from "./chat-turn-input";
import {
	type MaintenanceEffectResult,
	type ParentMaintenanceTask,
} from "./pi-parent-maintenance";
import {
	type ParentServiceAdmissionHost,
	type ParentServiceOperation,
} from "./pi-parent-service-admission";
import { type FacetTurnAnalyticsDataPointEvent } from "@tedix/api-contract/schemas/facet-turn-analytics";
import { type HarnessLoopPolicy } from "@tedix/context-core/harness-version";
import { type AudioAttachment, type TurnImagePart } from "@tedix/voice/stt";
import type { ComputerContinuationReadDeps } from "./computer-workflow-observation";
import type { ComputerWorkflowSegmentResult } from "./computer-workflow-segment";
import { type StepTelemetryPayload } from "./step-telemetry";

/**
 * Delegation seam for the runtime DO's turns: maintenance and admission,
 * turn telemetry, facet turns, chat workflows and workflow images.
 * No logic lives here.
 */
export abstract class AgentTediDOTurnMethods extends AgentTediDOToolMethods {
	protected async runMaintenanceEffects(
		task: ParentMaintenanceTask,
		operation: ParentServiceOperation,
	): Promise<MaintenanceEffectResult> {
		return runtimeParentTurns.runMaintenanceEffects.call(
			this.parentTurnsHost(),
			task,
			operation,
		);
	}

	protected parentServiceRunId(operation: ParentServiceOperation): string {
		return runtimeParentTurns.parentServiceRunId.call(
			this.parentTurnsHost(),
			operation,
		);
	}

	protected parentServiceAdmission(): ParentServiceAdmissionHost {
		return runtimeParentTurns.parentServiceAdmission.call(
			this.parentTurnsHost(),
		);
	}

	protected async runtimeReceiptHash(value: unknown): Promise<string> {
		return runtimeParentTurns.runtimeReceiptHash.call(
			this.parentTurnsHost(),
			value,
		);
	}

	protected async completeRuntimeTurn(
		runId: string,
		sourceId: string,
		receipt: unknown,
	): Promise<void> {
		return runtimeParentTurns.completeRuntimeTurn.call(
			this.parentTurnsHost(),
			runId,
			sourceId,
			receipt,
		);
	}

	protected runtimeAdmission(): RuntimeAdmissionDO | null {
		return runtimeParentTurns.runtimeAdmission.call(this.parentTurnsHost());
	}

	protected async dispatchAdmittedChatWorkflow(
		binding: "CHAT_TURN_WORKFLOW",
		params: ChatTurnParams & Pick<FacetWorkflowTurnInput, "operatorConsent">,
		options: Parameters<
			typeof runtimeParentTurns.dispatchAdmittedChatWorkflow
		>[2],
	) {
		return runtimeParentTurns.dispatchAdmittedChatWorkflow.call(
			this.parentTurnsHost(),
			binding,
			params,
			options,
		);
	}

	protected async acceptRuntimeTurn(
		runId: string,
		sessionKey: string,
		input: unknown,
		reuseAccepted = false,
	): Promise<void> {
		return runtimeParentTurns.acceptRuntimeTurn.call(
			this.parentTurnsHost(),
			runId,
			sessionKey,
			input,
			reuseAccepted,
		);
	}

	protected async recordAlarmMemoryLimitResetTelemetry(
		payload: Record<string, unknown>,
	): Promise<void> {
		return runtimeParentTurns.recordAlarmMemoryLimitResetTelemetry.call(
			this.parentTurnsHost(),
			payload,
		);
	}

	protected effectiveStepCeiling(): number | null {
		return runtimeParentTurns.effectiveStepCeiling.call(this.parentTurnsHost());
	}

	protected auditLoopPolicy(): HarnessLoopPolicy {
		return runtimeParentTurns.auditLoopPolicy.call(this.parentTurnsHost());
	}

	protected isEphemeralConversation(
		conversationId: string | null | undefined,
	): boolean {
		return runtimeParentTurns.isEphemeralConversation.call(
			this.parentTurnsHost(),
			conversationId,
		);
	}

	protected async resolveTurnTelemetry(
		opts?: Parameters<typeof runtimeParentTurns.resolveTurnTelemetry>[0],
	) {
		return runtimeParentTurns.resolveTurnTelemetry.call(
			this.parentTurnsHost(),
			opts,
		);
	}

	protected async recordStepEvent(
		payload: StepTelemetryPayload,
		options?: Parameters<typeof runtimeParentTurns.recordStepEvent>[1],
	) {
		return runtimeParentTurns.recordStepEvent.call(
			this.parentTurnsHost(),
			payload,
			options,
		);
	}

	protected async dispatchTurnMemoryEffects(
		input: Parameters<typeof runtimeMemory.dispatchTurnMemoryEffects>[0],
	) {
		return runtimeMemory.dispatchTurnMemoryEffects.call(
			this.memoryHost(),
			input,
		);
	}

	protected async resolveAttachmentTurn(
		userText: string,
		attachments: AudioAttachment[] | undefined,
		turn?: Parameters<typeof runtimeFacetTurns.resolveAttachmentTurn>[2],
	) {
		return runtimeFacetTurns.resolveAttachmentTurn.call(
			this.facetTurnsHost(),
			userText,
			attachments,
			turn,
		);
	}

	protected emitFacetTurnDatapoint(
		event: FacetTurnAnalyticsDataPointEvent,
	): void {
		return runtimeFacetTurns.emitFacetTurnDatapoint.call(
			this.facetTurnsHost(),
			event,
		);
	}

	protected async runJudgeFacetTurn(
		input: Parameters<typeof runtimeFacetTurns.runJudgeFacetTurn>[0],
	) {
		return runtimeFacetTurns.runJudgeFacetTurn.call(
			this.facetTurnsHost(),
			input,
		);
	}

	protected async runSynthesisFacetTurn(
		input: Parameters<typeof runtimeFacetTurns.runSynthesisFacetTurn>[0],
	) {
		return runtimeFacetTurns.runSynthesisFacetTurn.call(
			this.facetTurnsHost(),
			input,
		);
	}

	protected async prepareMcpFacetTurn(
		input: Parameters<typeof runtimeFacetTurns.prepareMcpFacetTurn>[0],
	) {
		return runtimeFacetTurns.prepareMcpFacetTurn.call(
			this.facetTurnsHost(),
			input,
		);
	}

	protected async runConversationFacetTurn(
		input: Parameters<typeof runtimeFacetTurns.runConversationFacetTurn>[0],
	) {
		return runtimeFacetTurns.runConversationFacetTurn.call(
			this.facetTurnsHost(),
			input,
		);
	}

	protected async streamConversationFacetTurn(
		input: Parameters<typeof runtimeFacetTurns.streamConversationFacetTurn>[0],
	) {
		return runtimeFacetTurns.streamConversationFacetTurn.call(
			this.facetTurnsHost(),
			input,
		);
	}

	protected logDanglingTurnIfAny(sessionKey: string, surface: string): void {
		return runtimeFacetTurns.logDanglingTurnIfAny.call(
			this.facetTurnsHost(),
			sessionKey,
			surface,
		);
	}

	protected async runDurableChatTurn(
		input: Parameters<typeof runtimeFacetTurns.runDurableChatTurn>[0],
	) {
		return runtimeFacetTurns.runDurableChatTurn.call(
			this.facetTurnsHost(),
			input,
		);
	}

	protected async landVoiceRecap(input: {
		sessionKey: string;
		recap: string;
		clientRequestId: string;
	}): Promise<{ ok: true; session_key: string; run_id: string }> {
		return runtimeFacetTurns.landVoiceRecap.call(this.facetTurnsHost(), input);
	}

	protected async armDelegatedWorkLeaseRenewal(runId: string): Promise<void> {
		return runtimeFacetTurns.armDelegatedWorkLeaseRenewal.call(
			this.facetTurnsHost(),
			runId,
		);
	}

	protected facetComputerReadDeps(
		input: FacetWorkflowTurnInput,
	): ComputerContinuationReadDeps {
		return runtimeFacetTurns.facetComputerReadDeps.call(
			this.facetTurnsHost(),
			input,
		);
	}

	protected async commitFacetWorkflowSegment(
		input: FacetWorkflowTurnInput & { dailyLog?: boolean },
		result: ComputerWorkflowSegmentResult,
	): Promise<FacetWorkflowTurnResult> {
		return runtimeFacetTurns.commitFacetWorkflowSegment.call(
			this.facetTurnsHost(),
			input,
			result,
		);
	}

	protected async runFacetWorkflowTurnImpl(
		input: FacetWorkflowTurnInput,
		completionText?: string,
		ownModelRef?: string,
		terminal?: Promise<boolean> | null,
	): Promise<FacetWorkflowTurnResult> {
		return runtimeFacetTurns.runFacetWorkflowTurnImpl.call(
			this.facetTurnsHost(),
			input,
			completionText,
			ownModelRef,
			terminal,
		);
	}

	protected async commitAssistantTurnImpl(
		input: Parameters<typeof runtimeFacetTurns.commitAssistantTurnImpl>[0],
	) {
		return runtimeFacetTurns.commitAssistantTurnImpl.call(
			this.facetTurnsHost(),
			input,
		);
	}

	protected broadcastWorkflowFailure(workflowId: string, error: string): void {
		return runtimeWorkflow.broadcastWorkflowFailure.call(
			this.workflowHost(),
			workflowId,
			error,
		);
	}

	protected async settleWorkflowFailure(
		workflowId: string,
		error: string,
		options?: Parameters<typeof runtimeWorkflow.settleWorkflowFailure>[2],
	) {
		return runtimeWorkflow.settleWorkflowFailure.call(
			this.workflowHost(),
			workflowId,
			error,
			options,
		);
	}

	protected async settleWorkflowSuccess(
		workflowId: string,
		result?: unknown,
	): Promise<void> {
		return runtimeWorkflow.settleWorkflowSuccess.call(
			this.workflowHost(),
			workflowId,
			result,
		);
	}

	protected async reconcileChatWorkflowTerminalInner(
		input: Parameters<
			typeof runtimeWorkflow.reconcileChatWorkflowTerminalInner
		>[0],
	) {
		return runtimeWorkflow.reconcileChatWorkflowTerminalInner.call(
			this.workflowHost(),
			input,
		);
	}

	protected async redriveTransientWorkflow(
		...args: Parameters<typeof runtimeWorkflow.redriveTransientWorkflow>
	): Promise<void> {
		return runtimeWorkflow.redriveTransientWorkflow.call(
			this.workflowHost(),
			...args,
		);
	}

	protected async recordWorkflowDispatch(
		workflowInstanceId: string,
		ctx: Parameters<typeof runtimeWorkflowDispatch.recordWorkflowDispatch>[1],
	) {
		return runtimeWorkflowDispatch.recordWorkflowDispatch.call(
			this.workflowHost(),
			workflowInstanceId,
			ctx,
		);
	}

	protected async recordWorkflowCancellation(
		runId: string,
		reason?: string,
	): Promise<void> {
		return runtimeWorkflowDispatch.recordWorkflowCancellation.call(
			this.workflowHost(),
			runId,
			reason,
		);
	}

	protected async isWorkflowRunCanceled(runId: string): Promise<boolean> {
		return runtimeWorkflowDispatch.isWorkflowRunCanceled.call(
			this.workflowHost(),
			runId,
		);
	}

	protected async clearWorkflowDispatch(
		workflowInstanceId: string,
		imageCleanup?: "terminal" | "cancelled",
	): Promise<void> {
		return runtimeWorkflowDispatch.clearWorkflowDispatch.call(
			this.workflowHost(),
			workflowInstanceId,
			imageCleanup,
		);
	}

	protected imageCleanupJournal(): WorkflowImageCleanup {
		return runtimeWorkflowImages.imageCleanupJournal.call(this.workflowHost());
	}

	protected async prepareNativeConversationImages(
		input: Parameters<
			typeof runtimeWorkflowImages.prepareNativeConversationImages
		>[0],
	) {
		return runtimeWorkflowImages.prepareNativeConversationImages.call(
			this.workflowHost(),
			input,
		);
	}

	protected async prepareWorkflowImages(
		runId: string,
		workflowInstanceId: string,
		images: TurnImagePart[],
		sessionKey: string,
	): Promise<WorkflowImageRef[]> {
		return runtimeWorkflowImages.prepareWorkflowImages.call(
			this.workflowHost(),
			runId,
			workflowInstanceId,
			images,
			sessionKey,
		);
	}

	protected async clearFanoutSlot(workflowInstanceId: string): Promise<void> {
		return runtimeWorkflowFanout.clearFanoutSlot.call(
			this.workflowHost(),
			workflowInstanceId,
		);
	}

	protected async mirrorWorkflowFailure(
		workflowId: string,
		error: string,
		assistantText?: string,
	): Promise<void> {
		return runtimeWorkflow.mirrorWorkflowFailure.call(
			this.workflowHost(),
			workflowId,
			error,
			assistantText,
		);
	}
}
