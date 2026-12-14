import { runtimeDurableCode } from "./runtime-durable-code";
import { runtimeChannels, type RuntimeChannelsHost } from "./runtime-channels";
import {
	confirmLegacyOrphanScheduleRemoval,
	durableObjectReference,
	isOrphanedIsolateForCron,
} from "./orphan-schedules";
import {
	type PolicyCronReconcileReceipt,
	type RuntimeCronHost,
} from "./runtime-cron";
import {
	cronProtectionError,
	loadPolicyPackCronTemplates,
	maybeReconcileCrons,
	reconcilePolicyPackCrons,
	reconcilePolicyPackCronsNow,
} from "./policy-pack-crons";
import { cronTool } from "./cron-tool";
import { stampCronExecution } from "./cron-fire";
import {
	runtimeFacetTurns,
	type RuntimeFacetTurnsHost,
} from "./runtime-facet-turns";
import { runtimeMemory, type RuntimeMemoryHost } from "./runtime-memory";
import { type ActiveTurnBinding, type State } from "./runtime-state";
import {
	runtimeParentTurns,
	type RuntimeParentTurnsHost,
} from "./runtime-parent-turns";
import {
	runtimeRepository,
	type RuntimeRepositoryHost,
} from "./runtime-repository";
import {
	runtimeToolAuthority,
	type RuntimeToolAuthorityHost,
} from "./runtime-tool-authority";
import { runtimeTrace, type RuntimeTraceHost } from "./runtime-trace";
import { runtimeWorkflow, type RuntimeWorkflowHost } from "./runtime-workflow";
import { runtimeWorkflowImages } from "./runtime-workflow-images";
import {
	runtimeWorkstation,
	type RuntimeWorkstationHost,
} from "./runtime-workstation";
import type { BridgeTurnInput } from "./bridge-turn-input";
import { type FacetHistoryInput } from "./facet-history-context";
import { type LearningTelemetry } from "./learning-telemetry";
import { RuntimeAdmissionDO } from "./runtime-admission-do";
import { WorkflowImageCleanup } from "./workflow-image-cleanup";
import { type WorkflowImageRef } from "./workflow-image-handoff";
import { Agent } from "agents";
import { type NativeAcpTurnInput } from "./acp-channel";
import type { ChatTurnParams } from "./chat-turn-input";
import {
	type MaintenanceEffectResult,
	type ParentMaintenanceTask,
	type ParentServiceAdmissionHost,
	type ParentServiceOperation,
	PiTelegram,
} from "./pi-parent-services";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import { type FacetTurnAnalyticsDataPointEvent } from "@tedix/api-contract/schemas/mcp-analytics";
import { type CompiledDirective } from "@tedix/context-core/compiler";
import { type HarnessLoopPolicy } from "@tedix/context-core/harness-version";
import { type RetrievedSkillMatch } from "@tedix/context-core/skill-retrieval";
import { type AudioAttachment, type TurnImagePart } from "@tedix/voice/stt";
import type { FiberInspection } from "agents";
import { type ToolSet } from "ai";
import type { LlmClient } from "./brain/llm-client";
import type { HttpPlatformClient } from "./brain/platform-client";
import type { SkillSearchEntry } from "./brain/platform-client-skills";
import { type TediBrowserSession } from "./browser-session";
import { type FrameSink } from "./chat-stream-hub";
import { type CronTemplateLike } from "./cron";
import { type CronBudgetSuppression } from "./cron-budget-control";
import {
	type ComputerEnvironment,
	ComputerEnvironmentController,
} from "./computer-environment";
import { type ComputerExecutionWakeRecord } from "./computer-execution-wake";
import {
	type ComputerContinuationReadDeps,
	type ComputerWorkflowSegmentResult,
} from "./computer-workflow-continuation";
import {
	type ComputerWorkspaceScope,
	ScopedComputerWorkspace,
} from "./computer-workspace-scope";
import {
	type FacetWorkflowTurnInput,
	type FacetWorkflowTurnResult,
} from "./delegated-work-lease";
import type { AgentMcpRuntime } from "./mcp-client-runtime";
import { type CronToolInput } from "./cron-tool-input";
import { type MemoryRecallReport } from "./memory-recall";
import { type ModelPolicySurface } from "./model-policy";
import { type ObserverToolExecutionEvidence } from "./observer-execution-evidence";
import { summarizeContextEntries } from "./pi-compaction";
import { type RepoCommitRow } from "./repo-commit-store";
import { DoSkillGuidanceStore } from "./skill-guidance-store-do";
import { DoSkillRetrievalCorpusStore } from "./skill-retrieval-corpus-store-do";
import { type StepTelemetryPayload } from "./step-telemetry";
import { type TelegramChannelLike } from "./telegram-config";
import {
	type TraceMemoryHit,
	type TraceSkillHit,
	type TraceToolStep,
} from "./trace-bundle-writer";
import {
	type WorkstationProcessCancelInput,
	type WorkstationProcessStartInput,
	type WorkstationProcessStatusInput,
	type WorkstationProcessWaitInput,
	type WorkstationReleaseInput,
	type WorkstationRequestInput,
	type WorkstationStatusInput,
} from "./workstation";
import { type WorkstationProvisioningCheckpoint } from "./workstation-provisioning";
import { type WorkstationTurnContext } from "./workstation-turn-context";

/**
 * The runtime DO's private delegation seam to the `runtime-*` modules. Each
 * method forwards to the module function that owns the behavior, bound to the
 * host adapter `AgentTediDO` supplies, so the host adapters in
 * `runtime-hosts.ts` and the tests keep addressing it as a DO member.
 * No logic lives here.
 */
export abstract class AgentTediDOHostMethods extends Agent<
	Cloudflare.Env,
	State
> {
	protected abstract parentTurnsHost(): RuntimeParentTurnsHost;
	protected abstract memoryHost(): RuntimeMemoryHost;
	protected abstract toolAuthorityHost(): RuntimeToolAuthorityHost;
	protected abstract cronHost(): RuntimeCronHost;
	protected abstract workstationHost(): RuntimeWorkstationHost;
	protected abstract repositoryHost(): RuntimeRepositoryHost;
	protected abstract facetTurnsHost(): RuntimeFacetTurnsHost;
	protected abstract workflowHost(): RuntimeWorkflowHost;
	protected abstract traceHost(): RuntimeTraceHost;
	protected abstract channelsHost(): RuntimeChannelsHost;

	protected async nativeTelegram(): Promise<PiTelegram | null> {
		return runtimeParentTurns.nativeTelegram.call(this.parentTurnsHost());
	}

	protected async cascadeCancelFanout(
		rootRunId: string,
		opts: { maxDepth?: number; maxTerminations?: number } = {},
	): Promise<{ terminated: string[] }> {
		return runtimeParentTurns.cascadeCancelFanout.call(
			this.parentTurnsHost(),
			rootRunId,
			opts,
		);
	}

	protected getMaxConcurrentWorkItems(): Promise<number> {
		return runtimeParentTurns.getMaxConcurrentWorkItems.call(
			this.parentTurnsHost(),
		);
	}

	protected clearActiveTurn(expected?: ActiveTurnBinding | null): void {
		return runtimeParentTurns.clearActiveTurn.call(
			this.parentTurnsHost(),
			expected,
		);
	}

	protected resolveIdentityFromD1(): Promise<{
		tediId: string;
		orgId: string;
		slug: string;
	} | null> {
		return runtimeParentTurns.resolveIdentityFromD1.call(
			this.parentTurnsHost(),
		);
	}

	protected async loadTelegramChannel(
		tediId: string,
		orgId?: string,
	): Promise<TelegramChannelLike | null> {
		return runtimeParentTurns.loadTelegramChannel.call(
			this.parentTurnsHost(),
			tediId,
			orgId,
		);
	}

	protected async loadTediGovernance(tediId: string) {
		return runtimeParentTurns.loadTediGovernance.call(
			this.parentTurnsHost(),
			tediId,
		);
	}

	protected async ensureDirectivesLoaded(): Promise<void> {
		return runtimeMemory.ensureDirectivesLoaded.call(this.memoryHost());
	}

	protected async ensureBrainDigestLoaded(): Promise<void> {
		return runtimeMemory.ensureBrainDigestLoaded.call(this.memoryHost());
	}

	protected getSkillGuidanceStore(): DoSkillGuidanceStore {
		return runtimeMemory.getSkillGuidanceStore.call(this.memoryHost());
	}

	protected ensureSkillGuidanceLoaded(): void {
		return runtimeMemory.ensureSkillGuidanceLoaded.call(this.memoryHost());
	}

	protected async skillGuidanceAddendum(): Promise<string> {
		return runtimeMemory.skillGuidanceAddendum.call(this.memoryHost());
	}

	protected getRetrievalCorpusStore(): DoSkillRetrievalCorpusStore {
		return runtimeMemory.getRetrievalCorpusStore.call(this.memoryHost());
	}

	protected ensureRetrievalCorpusLoaded(): void {
		return runtimeMemory.ensureRetrievalCorpusLoaded.call(this.memoryHost());
	}

	protected cacheRetrievalCorpus(entries: SkillSearchEntry[]): void {
		return runtimeMemory.cacheRetrievalCorpus.call(this.memoryHost(), entries);
	}

	protected async retrievedSkillsAddendum(
		userText: string,
		telemetryBinding?: ActiveTurnBinding | null,
	): Promise<string> {
		return runtimeMemory.retrievedSkillsAddendum.call(
			this.memoryHost(),
			userText,
			telemetryBinding,
		);
	}

	protected async recordSkillRetrieval(
		matches: RetrievedSkillMatch[],
		binding?: ActiveTurnBinding | null,
	): Promise<void> {
		return runtimeMemory.recordSkillRetrieval.call(
			this.memoryHost(),
			matches,
			binding,
		);
	}

	protected async buildAndCacheSkillGuidance(
		admittedRunId?: string,
	): Promise<string | null> {
		return runtimeMemory.buildAndCacheSkillGuidance.call(
			this.memoryHost(),
			admittedRunId,
		);
	}

	protected observerBeforeDispatch(
		admittedRunId?: string,
		cancellationRunId = admittedRunId,
		onDispatchReady?: () => void,
	): () => void {
		return runtimeMemory.observerBeforeDispatch.call(
			this.memoryHost(),
			admittedRunId,
			cancellationRunId,
			onDispatchReady,
		);
	}

	protected getObserverLlmClient(
		admittedRunId?: string,
		cancellationRunId = admittedRunId,
	): LlmClient {
		return runtimeMemory.getObserverLlmClient.call(
			this.memoryHost(),
			admittedRunId,
			cancellationRunId,
		);
	}

	protected async directivesPromptAddendum(
		userText: string,
		telemetryBinding?: ActiveTurnBinding | null,
		learningDisabled?: boolean,
	): Promise<string> {
		return runtimeMemory.directivesPromptAddendum.call(
			this.memoryHost(),
			userText,
			telemetryBinding,
			learningDisabled,
		);
	}

	protected async brainDigestAddendum(
		userText: string,
		onRecall?: (report: MemoryRecallReport) => void,
		sessionKey?: string | null,
		learningDisabled?: boolean,
		homeWorkOrder?: boolean,
	): Promise<string> {
		return runtimeMemory.brainDigestAddendum.call(
			this.memoryHost(),
			userText,
			onRecall,
			sessionKey,
			learningDisabled,
			homeWorkOrder,
		);
	}

	protected async cognitiveAddenda(
		sessionKey: string | null | undefined,
		userText: string,
		telemetryBinding?: ActiveTurnBinding | null,
		learningDisabled?: boolean,
		homeWorkOrder?: boolean,
		personChat?: boolean,
	): Promise<string> {
		return runtimeMemory.cognitiveAddenda.call(
			this.memoryHost(),
			sessionKey,
			userText,
			telemetryBinding,
			learningDisabled,
			homeWorkOrder,
			personChat,
		);
	}

	protected async recordDirectiveUsage(
		matches: Array<{ directive: CompiledDirective }>,
		binding?: ActiveTurnBinding | null,
	): Promise<void> {
		return runtimeMemory.recordDirectiveUsage.call(
			this.memoryHost(),
			matches,
			binding,
		);
	}

	protected async recordDirectiveInfluenceForTurn(
		assistantText: string,
		binding?: ActiveTurnBinding | null,
	): Promise<void> {
		return runtimeMemory.recordDirectiveInfluenceForTurn.call(
			this.memoryHost(),
			assistantText,
			binding,
		);
	}

	protected async getPlatformClient(): Promise<HttpPlatformClient | null> {
		return runtimeParentTurns.getPlatformClient.call(this.parentTurnsHost());
	}

	protected async getMcpRuntime(
		skipInitialSync = false,
	): Promise<AgentMcpRuntime | null> {
		return runtimeToolAuthority.getMcpRuntime.call(
			this.toolAuthorityHost(),
			skipInitialSync,
		);
	}

	protected async getDurableCodemodeRuntime(
		...args: Parameters<typeof runtimeDurableCode.getDurableCodemodeRuntime>
	) {
		return runtimeDurableCode.getDurableCodemodeRuntime.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async recordDurableCodemodeResult(
		...args: Parameters<typeof runtimeDurableCode.recordDurableCodemodeResult>
	) {
		return runtimeDurableCode.recordDurableCodemodeResult.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async runDurableCode(
		...args: Parameters<typeof runtimeDurableCode.runDurableCode>
	) {
		return runtimeDurableCode.runDurableCode.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async searchDurableCode(
		...args: Parameters<typeof runtimeDurableCode.searchDurableCode>
	) {
		return runtimeDurableCode.searchDurableCode.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async describeDurableCode(
		...args: Parameters<typeof runtimeDurableCode.describeDurableCode>
	) {
		return runtimeDurableCode.describeDurableCode.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async getDurableCodeExecution(
		...args: Parameters<typeof runtimeDurableCode.getDurableCodeExecution>
	) {
		return runtimeDurableCode.getDurableCodeExecution.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async listDurableCodeExecutions(
		...args: Parameters<typeof runtimeDurableCode.listDurableCodeExecutions>
	) {
		return runtimeDurableCode.listDurableCodeExecutions.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async approveDurableCodeExecution(
		...args: Parameters<typeof runtimeDurableCode.approveDurableCodeExecution>
	) {
		return runtimeDurableCode.approveDurableCodeExecution.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async rejectDurableCodeExecution(
		...args: Parameters<typeof runtimeDurableCode.rejectDurableCodeExecution>
	) {
		return runtimeDurableCode.rejectDurableCodeExecution.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async rollbackDurableCodeExecution(
		...args: Parameters<typeof runtimeDurableCode.rollbackDurableCodeExecution>
	) {
		return runtimeDurableCode.rollbackDurableCodeExecution.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async ensureIdentity(
		hints?: Parameters<typeof runtimeParentTurns.ensureIdentity>[0],
	) {
		return runtimeParentTurns.ensureIdentity.call(
			this.parentTurnsHost(),
			hints,
		);
	}

	protected maybeReconcileCrons(): void {
		return maybeReconcileCrons(this.cronHost());
	}

	protected async loadPolicyPackCronTemplates(
		tediId: string,
	): Promise<
		| { ok: true; templates: CronTemplateLike[] }
		| { ok: false; templates: CronTemplateLike[]; error: string }
	> {
		return loadPolicyPackCronTemplates(this.cronHost(), tediId);
	}

	protected async cronProtectionError(
		name: string | null | undefined,
		action: "remove" | "replace",
	): Promise<string | null> {
		return cronProtectionError(this.cronHost(), name, action);
	}

	protected reconcilePolicyPackCrons(
		options: { forceUpdate?: boolean } = {},
	): Promise<PolicyCronReconcileReceipt> {
		return reconcilePolicyPackCrons(this.cronHost(), options);
	}

	protected async reconcilePolicyPackCronsNow(
		options: { forceUpdate?: boolean } = {},
	): Promise<PolicyCronReconcileReceipt> {
		return reconcilePolicyPackCronsNow(this.cronHost(), options);
	}

	protected hintsFromHeaders(headers: Headers) {
		return runtimeParentTurns.hintsFromHeaders.call(
			this.parentTurnsHost(),
			headers,
		);
	}

	protected tediAigMetadata(
		source?: string,
		correlation?: Parameters<typeof runtimeParentTurns.tediAigMetadata>[1],
	) {
		return runtimeParentTurns.tediAigMetadata.call(
			this.parentTurnsHost(),
			source,
			correlation,
		);
	}

	protected async cronBudgetSuppression(): Promise<CronBudgetSuppression | null> {
		return runtimeParentTurns.cronBudgetSuppression.call(
			this.parentTurnsHost(),
		);
	}

	protected async suppressCronAfterBudgetFailure(
		workflowId: string,
		reason: string,
	): Promise<void> {
		return runtimeParentTurns.suppressCronAfterBudgetFailure.call(
			this.parentTurnsHost(),
			workflowId,
			reason,
		);
	}

	protected modelOverrideForSurface(
		surface: ModelPolicySurface,
	): { modelRef: string } | undefined {
		return runtimeParentTurns.modelOverrideForSurface.call(
			this.parentTurnsHost(),
			surface,
		);
	}

	protected modelOverrideForTurn(): { modelRef: string } | undefined {
		return runtimeParentTurns.modelOverrideForTurn.call(this.parentTurnsHost());
	}

	protected observerDeploymentForTurn(): string {
		return runtimeParentTurns.observerDeploymentForTurn.call(
			this.parentTurnsHost(),
		);
	}

	protected async ensureModelPolicy(): Promise<void> {
		return runtimeParentTurns.ensureModelPolicy.call(this.parentTurnsHost());
	}

	/**
	 * Thin DO seam over the extracted provisioning engine
	 * (`workstation-provisioning.ts`): resolves tedi identity, then delegates
	 * the reconcile-until-settled loop (and its stall liveness probe) to the
	 * deps-injected module function. Kept as a method because both the
	 * `open_computer` fiber callback and `onFiberRecovered` re-drive it.
	 */
	protected async reconcileWorkstationUntilSettled(
		input: WorkstationStatusInput | WorkstationProvisioningCheckpoint,
		options: Parameters<
			typeof runtimeWorkstation.reconcileWorkstationUntilSettled
		>[1],
	) {
		return runtimeWorkstation.reconcileWorkstationUntilSettled.call(
			this.workstationHost(),
			input,
			options,
		);
	}

	protected async requestWorkstationTool(
		input: WorkstationRequestInput,
		turnContext?: WorkstationTurnContext | null,
		confirmed?: (receipt: unknown) => Promise<void>,
	): Promise<unknown> {
		return runtimeWorkstation.requestWorkstationTool.call(
			this.workstationHost(),
			input,
			turnContext,
			confirmed,
		);
	}

	protected async startWorkstationProvisioningFiber(
		input: WorkstationStatusInput | WorkstationProvisioningCheckpoint,
		previous: FiberInspection | null,
		refreshKey?: string,
	) {
		return runtimeWorkstation.startWorkstationProvisioningFiber.call(
			this.workstationHost(),
			input,
			previous,
			refreshKey,
		);
	}

	protected async readLatestWorkstationProvisioningFiber(
		leaseId: string,
	): Promise<FiberInspection | null> {
		return runtimeWorkstation.readLatestWorkstationProvisioningFiber.call(
			this.workstationHost(),
			leaseId,
		);
	}

	protected async readWorkstationStatusTool(
		input: WorkstationStatusInput,
		turnContext?: WorkstationTurnContext | null,
		timeoutMs?: number,
		refreshId?: string,
	): Promise<unknown> {
		return runtimeWorkstation.readWorkstationStatusTool.call(
			this.workstationHost(),
			input,
			turnContext,
			timeoutMs,
			refreshId,
		);
	}

	protected async releaseWorkstationTool(
		input: WorkstationReleaseInput,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		return runtimeWorkstation.releaseWorkstationTool.call(
			this.workstationHost(),
			input,
			turnContext,
		);
	}

	/**
	 * Run the repo gates over the paths a repo_commit is about to publish.
	 *
	 * A human push runs these through `.githooks/pre-push`; repo_commit
	 * publishes over the GitHub API and never reaches that hook. A retained
	 * native process checks an isolated tree with exactly the proposed changes.
	 */
	protected async runRepoCommitGate(
		input: import("./repo-commit-snapshot").RepoSnapshotInput,
		turnContext: WorkstationTurnContext | null,
	): Promise<import("./repo-commit-gate").RepoCommitGateVerdict> {
		return runtimeWorkstation.runRepoCommitGate.call(
			this.workstationHost(),
			input,
			turnContext,
		);
	}

	protected async startWorkstationProcessTool(
		input: WorkstationProcessStartInput,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		return runtimeWorkstation.startWorkstationProcessTool.call(
			this.workstationHost(),
			input,
			turnContext,
		);
	}

	protected async readWorkstationProcessTool(
		input: WorkstationProcessStatusInput,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		return runtimeWorkstation.readWorkstationProcessTool.call(
			this.workstationHost(),
			input,
			turnContext,
		);
	}

	protected async waitWorkstationJobTool(
		input: Omit<WorkstationProcessWaitInput, "processId"> & { jobId: string },
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		return runtimeWorkstation.waitWorkstationJobTool.call(
			this.workstationHost(),
			input,
			turnContext,
		);
	}

	protected async readWorkstationJobTool(
		input: Omit<WorkstationProcessStatusInput, "processId"> & { jobId: string },
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		return runtimeWorkstation.readWorkstationJobTool.call(
			this.workstationHost(),
			input,
			turnContext,
		);
	}

	protected async cancelWorkstationProcessTool(
		input: WorkstationProcessCancelInput,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		return runtimeWorkstation.cancelWorkstationProcessTool.call(
			this.workstationHost(),
			input,
			turnContext,
		);
	}

	protected async cancelWorkstationJobTool(
		input: Omit<WorkstationProcessCancelInput, "processId"> & { jobId: string },
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		return runtimeWorkstation.cancelWorkstationJobTool.call(
			this.workstationHost(),
			input,
			turnContext,
		);
	}

	protected async resolveWorkstationTurnBinding(
		turnContext?:
			| (WorkstationTurnContext & { platform?: HttpPlatformClient })
			| null,
	): Promise<ActiveTurnBinding | null> {
		return runtimeWorkstation.resolveWorkstationTurnBinding.call(
			this.workstationHost(),
			turnContext,
		);
	}

	protected async recordWorkstationProcessArtifactRows(
		input: WorkstationProcessStatusInput | WorkstationProcessCancelInput,
		result: unknown,
		binding: ActiveTurnBinding | null,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		return runtimeWorkstation.recordWorkstationProcessArtifactRows.call(
			this.workstationHost(),
			input,
			result,
			binding,
			turnContext,
		);
	}

	protected computerEnvironment(
		scope: ComputerWorkspaceScope,
		turnContext: WorkstationTurnContext | null,
	): ComputerEnvironmentController {
		return runtimeWorkstation.computerEnvironment.call(
			this.workstationHost(),
			scope,
			turnContext,
		);
	}

	/**
	 * Start watching a detached command so its completion arrives as a turn.
	 *
	 * The watcher is the ordinary durable schedule this DO already uses for
	 * Workflow terminality: an alarm, a status read, and either a wake or a
	 * re-arm. It costs the model nothing, which is the whole point — the tool
	 * descriptions used to spend model rounds on exactly this poll.
	 */
	protected async armComputerExecutionWake(
		scope: ComputerWorkspaceScope,
		turnContext: WorkstationTurnContext | null,
		execution: {
			command: string;
			environment: ComputerEnvironment;
			executionId: string;
		},
		scheduleNotification = true,
	): Promise<void> {
		return runtimeWorkstation.armComputerExecutionWake.call(
			this.workstationHost(),
			scope,
			turnContext,
			execution,
			scheduleNotification,
		);
	}

	protected async rearmComputerExecutionWake(
		key: string,
		record: ComputerExecutionWakeRecord,
		attempt: number,
	): Promise<void> {
		return runtimeWorkstation.rearmComputerExecutionWake.call(
			this.workstationHost(),
			key,
			record,
			attempt,
		);
	}

	/**
	 * Deliver the completion as a durable turn on the SAME conversation that
	 * launched the command, through the one workflow dispatch path every other
	 * background turn uses.
	 */
	protected async dispatchComputerExecutionWake(
		record: ComputerExecutionWakeRecord,
		userText: string,
	): Promise<void> {
		return runtimeWorkstation.dispatchComputerExecutionWake.call(
			this.workstationHost(),
			record,
			userText,
		);
	}

	protected workstationAiTool(
		scope: ComputerWorkspaceScope,
		turnContext: WorkstationTurnContext | null,
	): ToolSet {
		return runtimeWorkstation.workstationAiTool.call(
			this.workstationHost(),
			scope,
			turnContext,
		);
	}

	protected async listArtifactFilesTool(input: {
		prefix?: string;
		limit?: number;
	}): Promise<unknown> {
		return runtimeRepository.listArtifactFilesTool.call(
			this.repositoryHost(),
			input,
		);
	}

	protected async readArtifactFileTool(
		input: Parameters<typeof runtimeRepository.readArtifactFileTool>[0],
	) {
		return runtimeRepository.readArtifactFileTool.call(
			this.repositoryHost(),
			input,
		);
	}

	protected async writeArtifactFileTool(
		input: Parameters<typeof runtimeRepository.writeArtifactFileTool>[0],
		runId: string | null | undefined,
	) {
		return runtimeRepository.writeArtifactFileTool.call(
			this.repositoryHost(),
			input,
			runId,
		);
	}

	protected async workspaceSnapshotTool(
		input: Parameters<typeof runtimeRepository.workspaceSnapshotTool>[0],
		computer: ScopedComputerWorkspace,
		runId: string | null | undefined,
	) {
		return runtimeRepository.workspaceSnapshotTool.call(
			this.repositoryHost(),
			input,
			computer,
			runId,
		);
	}

	protected artifactRepoAiTools(
		computer: ScopedComputerWorkspace,
		runId: string | null | undefined,
	): ToolSet {
		return runtimeRepository.artifactRepoAiTools.call(
			this.repositoryHost(),
			computer,
			runId,
		);
	}

	protected async recordArtifactTool(
		input: Parameters<typeof runtimeRepository.recordArtifactTool>[0],
		turnCtx: ActiveTurnBinding | null,
	) {
		return runtimeRepository.recordArtifactTool.call(
			this.repositoryHost(),
			input,
			turnCtx,
		);
	}

	protected async repoCloneTool(
		input: Parameters<typeof runtimeRepository.repoCloneTool>[0],
		computer: ScopedComputerWorkspace,
	) {
		return runtimeRepository.repoCloneTool.call(
			this.repositoryHost(),
			input,
			computer,
		);
	}

	protected async gitCliTool(
		input: Parameters<typeof runtimeRepository.gitCliTool>[0],
		computer: ScopedComputerWorkspace,
	) {
		return runtimeRepository.gitCliTool.call(
			this.repositoryHost(),
			input,
			computer,
		);
	}

	protected async repoLoadTool(
		input: Parameters<typeof runtimeRepository.repoLoadTool>[0],
		computer: ScopedComputerWorkspace,
	) {
		return runtimeRepository.repoLoadTool.call(
			this.repositoryHost(),
			input,
			computer,
		);
	}

	protected async repoCommitProposeTool(
		input: Parameters<typeof runtimeRepository.repoCommitProposeTool>[0],
		computer: Parameters<typeof runtimeRepository.repoCommitProposeTool>[1],
	) {
		return runtimeRepository.repoCommitProposeTool.call(
			this.repositoryHost(),
			input,
			computer,
		);
	}

	protected async drainPendingRepoCommits(): Promise<void> {
		return runtimeRepository.drainPendingRepoCommits.call(
			this.repositoryHost(),
		);
	}

	protected async recordRepoCommitDrainedEvent(row: RepoCommitRow) {
		return runtimeRepository.recordRepoCommitDrainedEvent.call(
			this.repositoryHost(),
			row,
		);
	}

	protected async repoCommitDrainTool(input: {
		approvalRequestId?: string;
		executionLedgerId?: string;
	}): Promise<unknown> {
		return runtimeRepository.repoCommitDrainTool.call(
			this.repositoryHost(),
			input,
		);
	}

	protected async repoCommitStatusTool(input: {
		approvalRequestId?: string;
		executionLedgerId?: string;
	}): Promise<unknown> {
		return runtimeRepository.repoCommitStatusTool.call(
			this.repositoryHost(),
			input,
		);
	}

	/**
	 * Bridge a parked codemode `execute` to the kernel approval ledger: create a
	 * HIGH-risk tediApprovalRequests card via apps/api (service binding). Returns
	 * the approval id, or null when the bridge is unavailable (fail-soft — the row
	 * stays parked; an operator can still authorize the session out-of-band).
	 */
	protected async proposeCodemodeExecuteApproval(
		input: Parameters<
			typeof runtimeToolAuthority.proposeCodemodeExecuteApproval
		>[0],
	) {
		return runtimeToolAuthority.proposeCodemodeExecuteApproval.call(
			this.toolAuthorityHost(),
			input,
		);
	}

	protected async scheduleCodemodeApprovalRepair(
		input: Parameters<
			typeof runtimeToolAuthority.scheduleCodemodeApprovalRepair
		>[0],
	) {
		return runtimeToolAuthority.scheduleCodemodeApprovalRepair.call(
			this.toolAuthorityHost(),
			input,
		);
	}

	/**
	 * Drain resolved codemode `execute` approvals at the start of each turn.
	 * `approved` → authorize one replay of the exact parked code hash so the
	 * model's re-issued `execute` can run inline; `rejected`/`cancelled`/`expired`
	 * → abandon the row. Fail-soft — never throws out of beforeTurn. The parked
	 * code is NOT re-run.
	 */
	protected async drainPendingCodemodeExecutions(): Promise<void> {
		return runtimeToolAuthority.drainPendingCodemodeExecutions.call(
			this.toolAuthorityHost(),
		);
	}

	protected browserAiTools(
		scope: ComputerWorkspaceScope | null,
		binding: ActiveTurnBinding | null,
	): ToolSet {
		return runtimeToolAuthority.browserAiTools.call(
			this.toolAuthorityHost(),
			scope,
			binding,
		);
	}

	protected browserHostnamePolicies() {
		return runtimeToolAuthority.browserHostnamePolicies.call(
			this.toolAuthorityHost(),
		);
	}

	protected getBrowserSession(): TediBrowserSession {
		return runtimeToolAuthority.getBrowserSession.call(
			this.toolAuthorityHost(),
		);
	}

	protected async requestBrowserTakeover(
		input: Parameters<typeof runtimeToolAuthority.requestBrowserTakeover>[0],
		binding: ActiveTurnBinding | null,
	) {
		return runtimeToolAuthority.requestBrowserTakeover.call(
			this.toolAuthorityHost(),
			input,
			binding,
		);
	}

	protected async browserTakeoverStatus(
		approvalRequestId: string,
		limit: number,
	): Promise<unknown> {
		return runtimeToolAuthority.browserTakeoverStatus.call(
			this.toolAuthorityHost(),
			approvalRequestId,
			limit,
		);
	}

	protected async browserLoginSession(
		action: "status" | "end",
	): Promise<unknown> {
		return runtimeToolAuthority.browserLoginSession.call(
			this.toolAuthorityHost(),
			action,
		);
	}

	protected async enforceBrowserTakeoverGate(toolName: string): Promise<void> {
		return runtimeToolAuthority.enforceBrowserTakeoverGate.call(
			this.toolAuthorityHost(),
			toolName,
		);
	}

	protected async recordBrowserEgressDenial(
		toolName: string,
		decision: Parameters<
			typeof runtimeToolAuthority.recordBrowserEgressDenial
		>[1],
		binding: ActiveTurnBinding | null,
	) {
		return runtimeToolAuthority.recordBrowserEgressDenial.call(
			this.toolAuthorityHost(),
			toolName,
			decision,
			binding,
		);
	}

	protected durableCodemodeAiTools(
		scope: ComputerWorkspaceScope,
		binding: ActiveTurnBinding | null,
	): ToolSet {
		return runtimeToolAuthority.durableCodemodeAiTools.call(
			this.toolAuthorityHost(),
			scope,
			binding,
		);
	}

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

	protected async hydrateFirstFacetTurnText(
		input: FacetHistoryInput,
	): Promise<string> {
		return runtimeFacetTurns.hydrateFirstFacetTurnText.call(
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
	): Promise<FacetWorkflowTurnResult> {
		return runtimeFacetTurns.runFacetWorkflowTurnImpl.call(
			this.facetTurnsHost(),
			input,
			completionText,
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
		ctx: Parameters<typeof runtimeWorkflow.recordWorkflowDispatch>[1],
	) {
		return runtimeWorkflow.recordWorkflowDispatch.call(
			this.workflowHost(),
			workflowInstanceId,
			ctx,
		);
	}

	protected async recordWorkflowCancellation(
		runId: string,
		reason?: string,
	): Promise<void> {
		return runtimeWorkflow.recordWorkflowCancellation.call(
			this.workflowHost(),
			runId,
			reason,
		);
	}

	protected async isWorkflowRunCanceled(runId: string): Promise<boolean> {
		return runtimeWorkflow.isWorkflowRunCanceled.call(
			this.workflowHost(),
			runId,
		);
	}

	protected async clearWorkflowDispatch(
		workflowInstanceId: string,
		imageCleanup?: "terminal" | "cancelled",
	): Promise<void> {
		return runtimeWorkflow.clearWorkflowDispatch.call(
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
		return runtimeWorkflow.clearFanoutSlot.call(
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
		input: Parameters<typeof runtimeChannels.completeEmailTurn>[0],
	) {
		return runtimeChannels.completeEmailTurn.call(this.channelsHost(), input);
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
