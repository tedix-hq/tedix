import { runtimeDurableCode } from "./runtime-durable-code";
import type { RuntimeChannelsHost } from "./runtime-channels-host";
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
import { type RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import { runtimeMemory, type RuntimeMemoryHost } from "./runtime-memory";
import { type ActiveTurnBinding, type State } from "./runtime-state";
import {
	runtimeParentTurns,
	type RuntimeParentTurnsHost,
} from "./runtime-parent-turns";
import { type RuntimeRepositoryHost } from "./runtime-repository";
import {
	runtimeToolAuthority,
	type RuntimeToolAuthorityHost,
} from "./runtime-tool-authority";
import type { RuntimeTraceHost } from "./runtime-trace-host";
import { type RuntimeWorkflowHost } from "./runtime-workflow-host";
import type { RuntimeWorkstationHost } from "./runtime-workstation-host";
import { Agent } from "agents";
import { PiTelegram } from "./pi-telegram";
import { type CompiledDirective } from "@tedix/context-core/compiler";
import { type RetrievedSkillMatch } from "@tedix/context-core/skill-retrieval";
import type { LlmClient } from "./brain/llm-client";
import type { HttpPlatformClient } from "./brain/platform-client";
import type { SkillSearchEntry } from "./brain/platform-client-skills";
import type { CronTemplateLike } from "./cron-reconcile";
import { type CronBudgetSuppression } from "./cron-budget-control";
import type { AgentMcpRuntime } from "./mcp-client-runtime";
import { type MemoryRecallReport } from "./memory-recall";
import { type ModelPolicySurface } from "./model-policy";
import { DoSkillGuidanceStore } from "./skill-guidance-store-do";
import { DoSkillRetrievalCorpusStore } from "./skill-retrieval-corpus-store-do";
import { type TelegramChannelLike } from "./telegram-config";

/**
 * First layer of the runtime DO's private delegation seam (see
 * `do-host-methods.ts`): the host adapters every layer forwards through,
 * plus identity, governance, memory and skill addenda, the durable Code Mode
 * runtime, policy-pack crons and model policy. No logic lives here.
 */
export abstract class AgentTediDOCognitionMethods extends Agent<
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
		scheduledMaintenance?: boolean,
	): Promise<string> {
		return runtimeMemory.brainDigestAddendum.call(
			this.memoryHost(),
			userText,
			onRecall,
			sessionKey,
			learningDisabled,
			homeWorkOrder,
			scheduledMaintenance,
		);
	}

	protected async cognitiveAddenda(
		sessionKey: string | null | undefined,
		userText: string,
		telemetryBinding?: ActiveTurnBinding | null,
		learningDisabled?: boolean,
		homeWorkOrder?: boolean,
		personChat?: boolean,
		scheduledMaintenance?: boolean,
	): Promise<string> {
		return runtimeMemory.cognitiveAddenda.call(
			this.memoryHost(),
			sessionKey,
			userText,
			telemetryBinding,
			learningDisabled,
			homeWorkOrder,
			personChat,
			scheduledMaintenance,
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
}
