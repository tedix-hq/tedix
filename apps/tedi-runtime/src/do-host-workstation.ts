import { AgentTediDOCognitionMethods } from "./do-host-cognition";
import { runtimeComputerExecution } from "./runtime-computer-execution";
import { runtimeWorkstation } from "./runtime-workstation";
import { runtimeWorkstationLease } from "./runtime-workstation-lease";
import { runtimeWorkstationSession } from "./runtime-workstation-session";
import type { FiberInspection } from "agents";
import type { ToolSet } from "ai";
import type { HttpPlatformClient } from "./brain/platform-client";
import type { ComputerEnvironmentController } from "./computer-environment";
import type { ComputerEnvironment } from "./computer-environment-types";
import type { ComputerExecutionWakeRecord } from "./computer-execution-wake";
import type { ComputerWorkspaceScope } from "./computer-workspace-scope";
import type { ActiveTurnBinding } from "./runtime-state";
import type {
	WorkstationProcessCancelInput,
	WorkstationProcessStartInput,
	WorkstationProcessStatusInput,
	WorkstationProcessWaitInput,
	WorkstationReleaseInput,
	WorkstationRequestInput,
	WorkstationStatusInput,
} from "./workstation-inputs";
import type { WorkstationProvisioningCheckpoint } from "./workstation-provisioning";
import type { WorkstationTurnContext } from "./workstation-turn-context";

/** DO delegates for workstation leases, processes and computer execution. */
export abstract class AgentTediDOWorkstationMethods extends AgentTediDOCognitionMethods {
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
		return runtimeWorkstationSession.runRepoCommitGate.call(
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
		return runtimeWorkstationSession.resolveWorkstationTurnBinding.call(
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
		return runtimeWorkstationSession.recordWorkstationProcessArtifactRows.call(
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
}
