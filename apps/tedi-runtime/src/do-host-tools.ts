import { AgentTediDOCognitionMethods } from "./do-host-cognition";
import { type ActiveTurnBinding } from "./runtime-state";
import { runtimeRepository } from "./runtime-repository";
import { runtimeRepositoryCommitPropose } from "./runtime-repository-commit-propose";
import { runtimeRepositoryCommits } from "./runtime-repository-commits";
import { runtimeRepositoryArtifacts } from "./runtime-repository-artifacts";
import { runtimeBrowserAuthority } from "./runtime-browser-authority";
import { runtimeBrowserSession } from "./runtime-browser-session";
import { runtimeBrowserTakeover } from "./runtime-browser-takeover";
import { runtimeToolAuthority } from "./runtime-tool-authority";
import { runtimeDurableCode } from "./runtime-durable-code";
import { runtimeComputerExecution } from "./runtime-computer-execution";
import { runtimeWorkstation } from "./runtime-workstation";
import { runtimeWorkstationLease } from "./runtime-workstation-lease";
import type { FiberInspection } from "agents";
import { type ToolSet } from "ai";
import type { HttpPlatformClient } from "./brain/platform-client";
import type { AgentMcpRuntime } from "./mcp-client-runtime";
import { type TediBrowserSession } from "./browser-session";
import { ComputerEnvironmentController } from "./computer-environment";
import type { ComputerEnvironment } from "./computer-environment-types";
import { type ComputerExecutionWakeRecord } from "./computer-execution-wake";
import {
	type ComputerWorkspaceScope,
	ScopedComputerWorkspace,
} from "./computer-workspace-scope";
import { type RepoCommitRow } from "./repo-commit-store";
import type {
	WorkstationProcessCancelInput,
	WorkstationProcessStartInput,
	WorkstationProcessStatusInput,
	WorkstationProcessWaitInput,
	WorkstationReleaseInput,
	WorkstationRequestInput,
	WorkstationStatusInput,
} from "./workstation-inputs";
import { type WorkstationProvisioningCheckpoint } from "./workstation-provisioning";
import { type WorkstationTurnContext } from "./workstation-turn-context";

/**
 * Delegation seam for the runtime DO's tool surfaces: workstation and
 * computer environment, artifact and repository tools, MCP and Code Mode
 * and browser tools. No logic lives here.
 */
export abstract class AgentTediDOToolMethods extends AgentTediDOCognitionMethods {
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
			typeof runtimeWorkstationLease.reconcileWorkstationUntilSettled
		>[1],
	) {
		return runtimeWorkstationLease.reconcileWorkstationUntilSettled.call(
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
		return runtimeWorkstationLease.requestWorkstationTool.call(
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
		return runtimeWorkstationLease.startWorkstationProvisioningFiber.call(
			this.workstationHost(),
			input,
			previous,
			refreshKey,
		);
	}

	protected async readLatestWorkstationProvisioningFiber(
		leaseId: string,
	): Promise<FiberInspection | null> {
		return runtimeWorkstationLease.readLatestWorkstationProvisioningFiber.call(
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
		return runtimeWorkstationLease.readWorkstationStatusTool.call(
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
		return runtimeWorkstationLease.releaseWorkstationTool.call(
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
		return runtimeComputerExecution.computerEnvironment.call(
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
		return runtimeComputerExecution.armComputerExecutionWake.call(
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
		return runtimeComputerExecution.rearmComputerExecutionWake.call(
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
		return runtimeComputerExecution.dispatchComputerExecutionWake.call(
			this.workstationHost(),
			record,
			userText,
		);
	}

	protected workstationAiTool(
		scope: ComputerWorkspaceScope,
		turnContext: WorkstationTurnContext | null,
	): ToolSet {
		return runtimeComputerExecution.workstationAiTool.call(
			this.workstationHost(),
			scope,
			turnContext,
		);
	}

	protected async listArtifactFilesTool(input: {
		prefix?: string;
		limit?: number;
	}): Promise<unknown> {
		return runtimeRepositoryArtifacts.listArtifactFilesTool.call(
			this.repositoryHost(),
			input,
		);
	}

	protected async readArtifactFileTool(
		input: Parameters<
			typeof runtimeRepositoryArtifacts.readArtifactFileTool
		>[0],
	) {
		return runtimeRepositoryArtifacts.readArtifactFileTool.call(
			this.repositoryHost(),
			input,
		);
	}

	protected async writeArtifactFileTool(
		input: Parameters<
			typeof runtimeRepositoryArtifacts.writeArtifactFileTool
		>[0],
		runId: string | null | undefined,
	) {
		return runtimeRepositoryArtifacts.writeArtifactFileTool.call(
			this.repositoryHost(),
			input,
			runId,
		);
	}

	protected async workspaceSnapshotTool(
		input: Parameters<
			typeof runtimeRepositoryArtifacts.workspaceSnapshotTool
		>[0],
		computer: ScopedComputerWorkspace,
		runId: string | null | undefined,
	) {
		return runtimeRepositoryArtifacts.workspaceSnapshotTool.call(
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
		return runtimeRepositoryArtifacts.artifactRepoAiTools.call(
			this.repositoryHost(),
			computer,
			runId,
		);
	}

	protected async recordArtifactTool(
		input: Parameters<typeof runtimeRepositoryArtifacts.recordArtifactTool>[0],
		turnCtx: ActiveTurnBinding | null,
	) {
		return runtimeRepositoryArtifacts.recordArtifactTool.call(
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
		input: Parameters<
			typeof runtimeRepositoryCommitPropose.repoCommitProposeTool
		>[0],
		computer: Parameters<
			typeof runtimeRepositoryCommitPropose.repoCommitProposeTool
		>[1],
	) {
		return runtimeRepositoryCommitPropose.repoCommitProposeTool.call(
			this.repositoryHost(),
			input,
			computer,
		);
	}

	protected async drainPendingRepoCommits(): Promise<void> {
		return runtimeRepositoryCommits.drainPendingRepoCommits.call(
			this.repositoryHost(),
		);
	}

	protected async recordRepoCommitDrainedEvent(row: RepoCommitRow) {
		return runtimeRepositoryCommits.recordRepoCommitDrainedEvent.call(
			this.repositoryHost(),
			row,
		);
	}

	protected async repoCommitDrainTool(input: {
		approvalRequestId?: string;
		executionLedgerId?: string;
	}): Promise<unknown> {
		return runtimeRepositoryCommits.repoCommitDrainTool.call(
			this.repositoryHost(),
			input,
		);
	}

	protected async repoCommitStatusTool(input: {
		approvalRequestId?: string;
		executionLedgerId?: string;
	}): Promise<unknown> {
		return runtimeRepositoryCommits.repoCommitStatusTool.call(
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
		return runtimeBrowserAuthority.browserAiTools.call(
			this.toolAuthorityHost(),
			scope,
			binding,
		);
	}

	protected browserHostnamePolicies() {
		return runtimeBrowserSession.browserHostnamePolicies.call(
			this.toolAuthorityHost(),
		);
	}

	protected getBrowserSession(): TediBrowserSession {
		return runtimeBrowserSession.getBrowserSession.call(
			this.toolAuthorityHost(),
		);
	}

	protected async requestBrowserTakeover(
		input: Parameters<typeof runtimeBrowserTakeover.requestBrowserTakeover>[0],
		binding: ActiveTurnBinding | null,
	) {
		return runtimeBrowserTakeover.requestBrowserTakeover.call(
			this.toolAuthorityHost(),
			input,
			binding,
		);
	}

	protected async browserTakeoverStatus(
		approvalRequestId: string,
		limit: number,
	): Promise<unknown> {
		return runtimeBrowserTakeover.browserTakeoverStatus.call(
			this.toolAuthorityHost(),
			approvalRequestId,
			limit,
		);
	}

	protected async browserLoginSession(
		action: "status" | "end",
	): Promise<unknown> {
		return runtimeBrowserSession.browserLoginSession.call(
			this.toolAuthorityHost(),
			action,
		);
	}

	protected async enforceBrowserTakeoverGate(toolName: string): Promise<void> {
		return runtimeBrowserTakeover.enforceBrowserTakeoverGate.call(
			this.toolAuthorityHost(),
			toolName,
		);
	}

	protected async recordBrowserEgressDenial(
		toolName: string,
		decision: Parameters<
			typeof runtimeBrowserAuthority.recordBrowserEgressDenial
		>[1],
		binding: ActiveTurnBinding | null,
	) {
		return runtimeBrowserAuthority.recordBrowserEgressDenial.call(
			this.toolAuthorityHost(),
			toolName,
			decision,
			binding,
		);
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
}
