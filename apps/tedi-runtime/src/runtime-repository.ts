import { coreQueryDb } from "@tedix/db/core-store/scope";
import { boundGitCliOutput, validateGitCliArgs } from "./computer-git-policy";
import { ScopedComputerWorkspace } from "./computer-workspace-scope";
import type { AgentTediDO } from "./do";
import { runRepoClone } from "./repo-clone";
import { runRepoLoad } from "./repo-load";
import { confineGitCwd, replaceRepoFallbackSnapshot } from "./repo-workspace";
import { identityValue } from "./facet-turn-context";
import { logTediRuntimeFailure } from "./runtime-failure-log";

export function clampPositiveInt(
	value: unknown,
	defaultValue: number,
	maxValue: number,
): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return defaultValue;
	return Math.max(1, Math.min(maxValue, Math.floor(value)));
}

export interface RuntimeRepositoryHost {
	ensureIdentity: AgentTediDO["ensureIdentity"];
	state: AgentTediDO["state"];
	env: AgentTediDO["env"];
	activeTurnBinding: AgentTediDO["activeTurnBinding"];
	getPlatformClient: AgentTediDO["getPlatformClient"];
	assertChatTurnActive: AgentTediDO["assertChatTurnActive"];
	dailyLogWriteLock: AgentTediDO["dailyLogWriteLock"];
	listArtifactFilesTool: AgentTediDO["listArtifactFilesTool"];
	readArtifactFileTool: AgentTediDO["readArtifactFileTool"];
	writeArtifactFileTool: AgentTediDO["writeArtifactFileTool"];
	workspaceSnapshotTool: AgentTediDO["workspaceSnapshotTool"];
	repoLoadTool: AgentTediDO["repoLoadTool"];
	runRepoCommitGate: AgentTediDO["runRepoCommitGate"];
	ctx: AgentTediDO["ctx"];
	getSqlRunner: AgentTediDO["getSqlRunner"];
	drainPendingRepoCommits: AgentTediDO["drainPendingRepoCommits"];
	recordRepoCommitDrainedEvent: AgentTediDO["recordRepoCommitDrainedEvent"];
	resolveIdentityFromD1: AgentTediDO["resolveIdentityFromD1"];
}

export const runtimeRepository = {
	/** Clone into the captured workspace using governed repository configuration. */
	async repoCloneTool(
		this: RuntimeRepositoryHost,
		input: {
			ref?: unknown;
			paths?: unknown;
			depth?: unknown;
		},
		computer: ScopedComputerWorkspace,
	): Promise<unknown> {
		try {
			await this.ensureIdentity();
			const tediId = identityValue(this.state.tediId);
			if (!tediId) return { ok: false, error: "identity_not_resolved" };
			return await runRepoClone(
				{
					db: coreQueryDb(this.env),
					masterKey: (this.env as { SECRETS_MASTER_KEY?: string })
						.SECRETS_MASTER_KEY,
					clone: (options) => computer.git.clone(options),
					// Clean a failed/partial clone so a retry re-clones into a
					// fresh tree instead of colliding with a half-written copy (P2).
					removeCloneDir: async () => {
						await computer.workspace.rm("repo", {
							recursive: true,
							force: true,
						});
					},
					loadFilesFallback: async ({ ref, paths }) => {
						const result = await this.repoLoadTool({ ref, paths }, computer);
						return result && typeof result === "object"
							? (result as Record<string, unknown>)
							: { ok: false, error: "repo_load_fallback_failed" };
					},
					replaceFallbackSnapshot: (files) =>
						replaceRepoFallbackSnapshot(computer.workspace, files),
				},
				{
					tediId,
					ref: typeof input.ref === "string" ? input.ref : undefined,
					paths: Array.isArray(input.paths)
						? (input.paths as string[])
						: undefined,
					depth: typeof input.depth === "number" ? input.depth : undefined,
				},
			);
		} catch (err) {
			logTediRuntimeFailure("tedi.workstation.repo_clone_failed", err);
			return { ok: false, error: "clone_failed" };
		}
	},
	async gitCliTool(
		this: RuntimeRepositoryHost,
		input: {
			args?: unknown;
			cwd?: unknown;
		},
		computer: ScopedComputerWorkspace,
	): Promise<unknown> {
		try {
			const validated = validateGitCliArgs(input.args);
			if (!validated.ok) return validated;
			// P1: confine caller cwd under the repo root (reject escapes).
			const confinedCwd = confineGitCwd(input.cwd);
			if (!confinedCwd.ok) return confinedCwd;
			await this.ensureIdentity();
			const identity =
				identityValue(this.state.slug) ??
				identityValue(this.state.tediId) ??
				"tedi";
			const result = await computer.git.cli({
				argv: validated.argv,
				cwd: confinedCwd.cwd,
				env: {
					GIT_AUTHOR_NAME: identity,
					GIT_AUTHOR_EMAIL: `${identity}@tedix.tech`,
					GIT_COMMITTER_NAME: identity,
					GIT_COMMITTER_EMAIL: `${identity}@tedix.tech`,
				},
			});
			// P1: bound buffered stdout/stderr before returning.
			return boundGitCliOutput({ ok: result.exitCode === 0, ...result });
		} catch (err) {
			logTediRuntimeFailure("tedi.workstation.git_cli_failed", err);
			return { ok: false, error: "git_cli_failed" };
		}
	},
	async repoLoadTool(
		this: RuntimeRepositoryHost,
		input: {
			paths?: unknown;
			ref?: unknown;
			maxFiles?: unknown;
		},
		computer: ScopedComputerWorkspace,
	): Promise<unknown> {
		try {
			await this.ensureIdentity();
			const tediId = identityValue(this.state.tediId);
			if (!tediId) return { ok: false, error: "identity_not_resolved" };

			const paths = Array.isArray(input.paths) ? (input.paths as string[]) : [];
			return await runRepoLoad(
				{
					db: coreQueryDb(this.env),
					masterKey: (this.env as { SECRETS_MASTER_KEY?: string })
						.SECRETS_MASTER_KEY,
					writeFile: (path: string, content: string) =>
						computer.workspace.writeFile(path, content),
					writeFileStream: (path, content) =>
						computer.workspace.writeFileStream(path, content),
				},
				{
					tediId,
					paths,
					ref: typeof input.ref === "string" ? input.ref : undefined,
					maxFiles:
						typeof input.maxFiles === "number" ? input.maxFiles : undefined,
				},
			);
		} catch (err) {
			logTediRuntimeFailure("tedi.workstation.repo_load_failed", err);
			return { ok: false, error: "repo_load_failed" };
		}
	},
};
