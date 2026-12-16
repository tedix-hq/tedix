import { AgentTediDOTurnMethods } from "./do-host-turns";
import { runtimeChannels } from "./runtime-channels";
import { runtimeEmailChannel } from "./runtime-email-channel";
import {
	confirmLegacyOrphanScheduleRemoval,
	durableObjectReference,
	isOrphanedIsolateForCron,
} from "./orphan-schedules";
import { cronTool } from "./cron-tool";
import { stampCronExecution } from "./cron-fire";
import { runtimeMemory } from "./runtime-memory";
import { runtimeParentTurns } from "./runtime-parent-turns";
import { runtimeTrace } from "./runtime-trace";
import type { BridgeTurnInput } from "./bridge-turn-input";
import { type LearningTelemetry } from "./learning-telemetry";
import { type NativeAcpTurnInput } from "./acp-channel";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import type { HttpPlatformClient } from "./brain/platform-client";
import { type FrameSink } from "./chat-stream-hub";
import { type CronToolInput } from "./cron-tool-input";
import { type ObserverToolExecutionEvidence } from "./observer-execution-evidence";
import { summarizeContextEntries } from "./pi-compaction";
import {
	type TraceMemoryHit,
	type TraceSkillHit,
	type TraceToolStep,
} from "./trace-bundle-writer";

/**
 * The runtime DO's private delegation seam to the `runtime-*` modules. Each
 * method forwards to the module function that owns the behavior, bound to the
 * host adapter `AgentTediDO` supplies, so the host adapters in the
 * `runtime-hosts-*.ts` modules and the tests keep addressing it as a DO member.
 * The class chain splits it by responsibility: `do-host-cognition.ts`,
 * `do-host-tools.ts`, `do-host-turns.ts`, and here the trace buffers, cron
 * firing, compaction and chat channels. No logic lives here.
 */
export abstract class AgentTediDOHostMethods extends AgentTediDOTurnMethods {
	protected async runBridgeTurnInner(
		payload: BridgeTurnInput,
		signal: AbortSignal,
		telemetry: LearningTelemetry,
		deadlineAt: number,
	): Promise<void> {
		return runtimeMemory.runBridgeTurnInner.call(
			this.memoryHost(),
			payload,
			signal,
			telemetry,
			deadlineAt,
		);
	}

	protected recordPendingTraceIds(
		runId: string,
		rationaleRecordIds: string[],
		artifactIds: string[],
	): void {
		return runtimeTrace.recordPendingTraceIds.call(
			this.traceHost(),
			runId,
			rationaleRecordIds,
			artifactIds,
		);
	}

	protected getPendingTraceIds(runId: string): {
		rationaleRecordIds: string[];
		artifactIds: string[];
	} {
		return runtimeTrace.getPendingTraceIds.call(this.traceHost(), runId);
	}

	protected bufferToolStep(runId: string, step: TraceToolStep): void {
		return runtimeTrace.bufferToolStep.call(this.traceHost(), runId, step);
	}

	protected bufferFacetToolCall(runId: string, toolName: string): number {
		return runtimeTrace.bufferFacetToolCall.call(
			this.traceHost(),
			runId,
			toolName,
		);
	}

	protected async completeFacetToolCall(input: {
		runId: string;
		stepNumber: number;
		toolName: string;
		finishReason: string;
		resultDigest?: string;
	}): Promise<void> {
		return runtimeTrace.completeFacetToolCall.call(this.traceHost(), input);
	}

	protected peekToolResultCount(runId: string): number {
		return runtimeTrace.peekToolResultCount.call(this.traceHost(), runId);
	}

	protected peekTotalTokens(runId: string): number | null {
		return runtimeTrace.peekTotalTokens.call(this.traceHost(), runId);
	}

	protected peekPendingToolSteps(runId: string): TraceToolStep[] {
		return runtimeTrace.peekPendingToolSteps.call(this.traceHost(), runId);
	}

	protected runHadFacetToolError(runId: string): boolean {
		return runtimeTrace.runHadFacetToolError.call(this.traceHost(), runId);
	}

	protected toolCallRefsForRun(runId: string): string[] {
		return runtimeTrace.toolCallRefsForRun.call(this.traceHost(), runId);
	}

	protected toolExecutionEvidenceForRun(
		runId: string,
	): ObserverToolExecutionEvidence[] {
		return runtimeTrace.toolExecutionEvidenceForRun.call(
			this.traceHost(),
			runId,
		);
	}

	protected takePendingToolSteps(runId: string): TraceToolStep[] {
		return runtimeTrace.takePendingToolSteps.call(this.traceHost(), runId);
	}

	protected async buildMemoryHitsForBundle(): Promise<TraceMemoryHit[]> {
		return runtimeTrace.buildMemoryHitsForBundle.call(this.traceHost());
	}

	protected async buildSkillHitsForBundle(): Promise<TraceSkillHit[]> {
		return runtimeTrace.buildSkillHitsForBundle.call(this.traceHost());
	}

	protected async cronTool(
		input: CronToolInput,
		boundSessionKey?: string,
	): Promise<unknown> {
		return cronTool(this.cronHost(), input, boundSessionKey);
	}

	protected durableObjectReference(): string {
		return durableObjectReference(this.cronHost());
	}

	protected async isOrphanedIsolateForCron(): Promise<boolean> {
		return isOrphanedIsolateForCron(this.cronHost());
	}

	protected async confirmLegacyOrphanScheduleRemoval(
		scheduleIds: string[],
	): Promise<string[]> {
		return confirmLegacyOrphanScheduleRemoval(this.cronHost(), scheduleIds);
	}

	protected async stampCronExecution(stamp: {
		phase: "started" | "finished";
		fireKey: string;
		cronName: string;
		runId?: string;
		startedAt: string;
		finishedAt?: string;
		status?: "success" | "failure";
		transitions?: Record<string, unknown>;
		error?: string;
	}): Promise<void> {
		return stampCronExecution(this.cronHost(), stamp);
	}

	protected async ensureActiveHarnessVersion(
		platform: HttpPlatformClient,
		tediId: string,
		orgId: string | undefined,
	): Promise<string | null> {
		return runtimeTrace.ensureActiveHarnessVersion.call(
			this.traceHost(),
			platform,
			tediId,
			orgId,
		);
	}

	protected async emitTraceBundleForRun(
		opts: Parameters<typeof runtimeTrace.emitTraceBundleForRun>[0],
	) {
		return runtimeTrace.emitTraceBundleForRun.call(this.traceHost(), opts);
	}

	protected async scoreTurn(
		opts: Parameters<typeof runtimeTrace.scoreTurn>[0],
	) {
		return runtimeTrace.scoreTurn.call(this.traceHost(), opts);
	}

	protected async emitFailureTraceBundle(
		opts: Parameters<typeof runtimeTrace.emitFailureTraceBundle>[0],
	) {
		return runtimeTrace.emitFailureTraceBundle.call(this.traceHost(), opts);
	}

	protected async prepareCompaction(
		sessionKey: string,
		opts?: Parameters<typeof runtimeMemory.prepareCompaction>[1],
	) {
		return runtimeMemory.prepareCompaction.call(
			this.memoryHost(),
			sessionKey,
			opts,
		);
	}

	protected async summarizeAdmittedCompaction(
		entries: Parameters<typeof summarizeContextEntries>[1],
		previousSummary: string | undefined,
		sessionKey: string,
		options: { modelRef: string | null; deployment: string | null },
		operationId: string,
		observer?: Parameters<typeof runtimeMemory.summarizeAdmittedCompaction>[5],
	) {
		return runtimeMemory.summarizeAdmittedCompaction.call(
			this.memoryHost(),
			entries,
			previousSummary,
			sessionKey,
			options,
			operationId,
			observer,
		);
	}

	protected async runCompaction(
		sessionKey: string,
		opts?: Parameters<typeof runtimeMemory.runCompaction>[1],
		acceptedOperationId?: string,
	) {
		return runtimeMemory.runCompaction.call(
			this.memoryHost(),
			sessionKey,
			opts,
			acceptedOperationId,
		);
	}

	protected async enqueueCompaction(sessionKey: string): Promise<void> {
		return runtimeMemory.enqueueCompaction.call(this.memoryHost(), sessionKey);
	}

	protected async mirrorFailedTurn(
		input: Parameters<typeof runtimeParentTurns.mirrorFailedTurn>[0],
	) {
		return runtimeParentTurns.mirrorFailedTurn.call(
			this.parentTurnsHost(),
			input,
		);
	}

	protected async enqueueLedgerOutbox(event: TediRuntimeEvent): Promise<void> {
		return runtimeParentTurns.enqueueLedgerOutbox.call(
			this.parentTurnsHost(),
			event,
		);
	}

	protected async completeEmailTurn(
		input: Parameters<typeof runtimeEmailChannel.completeEmailTurn>[0],
	) {
		return runtimeEmailChannel.completeEmailTurn.call(
			this.channelsHost(),
			input,
		);
	}

	protected async streamChatTurn(
		input: NativeAcpTurnInput,
		serviceOperationId?: string,
	): Promise<Response> {
		return runtimeChannels.streamChatTurn.call(
			this.channelsHost(),
			input,
			serviceOperationId,
		);
	}

	protected sseControllerSink(
		controller: ReadableStreamDefaultController<Uint8Array>,
	): FrameSink {
		return runtimeChannels.sseControllerSink.call(
			this.channelsHost(),
			controller,
		);
	}

	protected resumeChatStream(request: Request, url: URL): Response {
		return runtimeChannels.resumeChatStream.call(
			this.channelsHost(),
			request,
			url,
		);
	}

	// Fallback: session-filtered projection of the append-only session store (`sessionRepo.listTurns`)
	// cache, used by `readMessagesForSession` only when the D1 ledger (canonical)
	// is empty/unavailable.
	protected messagesForSession(sessionKey: string) {
		return runtimeParentTurns.messagesForSession.call(
			this.parentTurnsHost(),
			sessionKey,
		);
	}

	protected async readMessagesForSession(sessionKey: string, limit?: number) {
		return runtimeParentTurns.readMessagesForSession.call(
			this.parentTurnsHost(),
			sessionKey,
			limit,
		);
	}

	protected async readConversationForSession(sessionKey: string) {
		return runtimeParentTurns.readConversationForSession.call(
			this.parentTurnsHost(),
			sessionKey,
		);
	}

	protected async readConversationSummaryForSession(sessionKey: string) {
		return runtimeParentTurns.readConversationSummaryForSession.call(
			this.parentTurnsHost(),
			sessionKey,
		);
	}
}
