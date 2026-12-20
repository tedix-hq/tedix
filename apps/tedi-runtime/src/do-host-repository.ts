import { AgentTediDOWorkstationMethods } from "./do-host-workstation";
import { runtimeRepository } from "./runtime-repository";
import { runtimeRepositoryArtifacts } from "./runtime-repository-artifacts";
import { runtimeRepositoryCommitPropose } from "./runtime-repository-commit-propose";
import { runtimeRepositoryCommits } from "./runtime-repository-commits";
import type { ToolSet } from "ai";
import type { ScopedComputerWorkspace } from "./computer-workspace-scope";
import type { RepoCommitRow } from "./repo-commit-store";
import type { ActiveTurnBinding } from "./runtime-state";

/** DO delegates for workspace artifacts and repository tools. */
export abstract class AgentTediDORepositoryMethods extends AgentTediDOWorkstationMethods {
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
}
