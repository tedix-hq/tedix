import type { WorkstationRepoStrategy } from "@tedix/api-contract/schemas/workstation-profile";
import type { TediConfig } from "../types";
import { startCheckoutOperation } from "./checkout-lock";
import {
	WorkstationDispatchUnknownError,
	type WorkstationRuntimeBody,
} from "./computer-body";
import { WORKSTATION_REPOS_DIR } from "./paths";
import {
	isGitCredentialUnavailableError,
	nativeExecOrThrow,
	observeRepoCloneExecution,
	readRepoSyncErrorMarker,
	REPO_CLONE_TIMEOUT_MS,
	repoStrategyFromOptions,
	unsupportedRepoStrategyResult,
} from "./repo-clone-execution";
import {
	repoTransactionCommand,
	runRepoTransaction,
	type RepoTreePreflight,
} from "./repo-preflight";
import { repoSyncFailure } from "./repo-sync-failure";
import {
	normalizeReposRoot,
	repoMarkerContent,
	resolveRepoWorkdir,
	shellSingleQuote,
	validateRepoBranch,
} from "./repo-workdir";

const DEFAULT_REPO_MARKER_FILE = ".git/tedix-workstation-repo.json";

export type RepoSyncOptions = {
	authorize?: () => Promise<void>;
	/** The caller just saw this checkout complete, with no clone or sync error. */
	checkoutReady?: boolean;
	originalPreflight?: RepoTreePreflight;
	markerFile?: string;
	repoStrategy?: WorkstationRepoStrategy;
	reposRoot?: string;
	/** Label recorded on a quarantine commit made by this sync. */
	turnKey?: string;
	workdirSource?: "configured-or-derived" | "derived";
};

export type RepoSyncResult =
	| {
			configured: false;
			strategy: WorkstationRepoStrategy;
			status: "not_configured";
	  }
	| {
			branch: string;
			configured: true;
			repoUrl: string;
			strategy: WorkstationRepoStrategy;
			status:
				| "cloned"
				| "dirty"
				| "failed"
				| "refused"
				| "skipped_credentials"
				| "syncing"
				| "unsupported_strategy"
				| "updated";
			workdir: string;
			error?: string;
			executionId?: string;
			executionState?: "admitting" | "missing" | "running" | "terminal";
			orphanedPath?: string;
			treePreflight?: RepoTreePreflight;
	  };

function classifyRepoSyncError(repoUrl: string, error: unknown) {
	const dispatchUnknown = error instanceof WorkstationDispatchUnknownError;
	const status = dispatchUnknown
		? "syncing"
		: isGitCredentialUnavailableError(error)
			? "skipped_credentials"
			: "failed";
	return {
		status,
		...(dispatchUnknown
			? { executionId: error.executionId, executionState: "admitting" as const }
			: {}),
		error: repoSyncFailure(
			repoUrl,
			error instanceof Error ? error.message : String(error),
		),
	} as const;
}

export async function syncRepoIfConfigured(
	sandbox: WorkstationRuntimeBody,
	tediConfig: TediConfig,
	options: RepoSyncOptions = {},
): Promise<RepoSyncResult> {
	const strategy = repoStrategyFromOptions(options),
		repo = tediConfig.repoConfig;
	if (!repo) return { configured: false, status: "not_configured", strategy };
	let workdir = "",
		branch = "";
	try {
		workdir = resolveRepoWorkdir(
			repo,
			normalizeReposRoot(options.reposRoot ?? WORKSTATION_REPOS_DIR),
			options.workdirSource ?? "configured-or-derived",
		);
		branch = validateRepoBranch(repo.branch || "main");
		const base = {
			configured: true as const,
			branch,
			workdir,
			repoUrl: repo.repoUrl,
			strategy,
		};
		if (strategy !== "clone") return unsupportedRepoStrategyResult(base);
		const observed = await observeRepoCloneExecution(sandbox, {
			branch,
			workdir,
			repoUrl: repo.repoUrl,
		});
		if (observed?.state === "admitting" || observed?.state === "running")
			return {
				...base,
				status: "syncing",
				executionId: observed.processId,
				executionState: observed.state,
			};
		if (observed?.state === "terminal" && observed.exitCode !== 0)
			return {
				...base,
				status: isGitCredentialUnavailableError(
					observed.stderr || observed.stdout,
				)
					? "skipped_credentials"
					: "failed",
				executionId: observed.processId,
				executionState: "terminal",
				error: repoSyncFailure(
					repo.repoUrl,
					observed.stderr || observed.stdout || "Native clone failed",
				),
			};
		const processId = `repo-clone-${crypto.randomUUID()}`;
		const input = {
			mode: "sync",
			workdir,
			branch,
			repoUrl: repo.repoUrl,
			turnKey: options.turnKey ?? "repo-sync",
			at: new Date().toISOString(),
			markerFile: options.markerFile ?? DEFAULT_REPO_MARKER_FILE,
			repoMarker: JSON.parse(
				repoMarkerContent(tediConfig, repo, strategy, workdir),
			),
			processId,
			terminalId: observed?.processId,
		};
		const result = await runRepoTransaction<
			Extract<RepoSyncResult, { configured: true }> & { needsClone?: boolean }
		>(sandbox, input, options.authorize ?? (async () => {}));
		if (result.needsClone) {
			try {
				await startCheckoutOperation(sandbox, {
					command: repoTransactionCommand({ ...input, mode: "clone" }),
					executionId: processId,
					timeout: REPO_CLONE_TIMEOUT_MS,
					authorize: options.authorize ?? (async () => {}),
				});
			} catch (error) {
				return {
					...base,
					status: "syncing",
					executionId: processId,
					executionState: "admitting",
					error: error instanceof Error ? error.message : String(error),
				};
			}
			return {
				...base,
				status: "syncing",
				executionId: processId,
				executionState: "running",
				orphanedPath: result.orphanedPath,
			};
		}
		return {
			...base,
			...result,
			...(result.error
				? { error: repoSyncFailure(repo.repoUrl, result.error) }
				: {}),
		};
	} catch (error) {
		return {
			configured: true,
			branch,
			workdir,
			repoUrl: repo.repoUrl,
			strategy,
			...classifyRepoSyncError(repo.repoUrl, error),
		};
	}
}

export async function readRepoSyncStatus(
	sandbox: WorkstationRuntimeBody,
	tediConfig: TediConfig,
	options: RepoSyncOptions = {},
): Promise<RepoSyncResult> {
	const repoStrategy = repoStrategyFromOptions(options);
	const repo = tediConfig.repoConfig;
	if (!repo) {
		return {
			configured: false,
			status: "not_configured",
			strategy: repoStrategy,
		};
	}

	const reposRoot = normalizeReposRoot(
		options.reposRoot ?? WORKSTATION_REPOS_DIR,
	);
	const workdirSource = options.workdirSource ?? "configured-or-derived";
	let workdir = "";
	let branch = "";
	try {
		workdir = resolveRepoWorkdir(repo, reposRoot, workdirSource);
		branch = validateRepoBranch(repo.branch || "main");
		if (repoStrategy !== "clone") {
			return unsupportedRepoStrategyResult({
				branch,
				repoUrl: repo.repoUrl,
				strategy: repoStrategy,
				workdir,
			});
		}
		if (options.checkoutReady)
			return {
				branch,
				configured: true,
				repoUrl: repo.repoUrl,
				status: "updated",
				strategy: repoStrategy,
				workdir,
			};
		const execution = await observeRepoCloneExecution(sandbox, {
			branch,
			repoUrl: repo.repoUrl,
			workdir,
		});
		if (execution?.state === "admitting" || execution?.state === "running") {
			return {
				branch,
				configured: true,
				executionId: execution.processId,
				executionState: execution.state,
				repoUrl: repo.repoUrl,
				status: "syncing",
				strategy: repoStrategy,
				workdir,
			};
		}
		const marker = await readRepoSyncErrorMarker(sandbox, workdir);
		if (marker?.error) {
			return {
				branch,
				configured: true,
				error: repoSyncFailure(
					repo.repoUrl,
					marker.at ? `${marker.error} (recorded ${marker.at})` : marker.error,
				),
				...(execution
					? {
							executionId: execution.processId,
							executionState: execution.state,
						}
					: {}),
				repoUrl: repo.repoUrl,
				status:
					marker.status === "skipped_credentials"
						? "skipped_credentials"
						: marker.status === "refused"
							? "refused"
							: "failed",
				strategy: repoStrategy,
				workdir,
			};
		}
		if (execution?.state === "terminal" && execution.exitCode !== 0) {
			const detail = execution.stderr || execution.stdout || "no output";
			return {
				branch,
				configured: true,
				error: repoSyncFailure(
					repo.repoUrl,
					`Cloudflare Sandbox clone failed with exitCode=${execution.exitCode}: ${repo.repoUrl}\n${detail}`,
				),
				executionId: execution.processId,
				executionState: "terminal",
				repoUrl: repo.repoUrl,
				status: isGitCredentialUnavailableError(detail)
					? "skipped_credentials"
					: "failed",
				strategy: repoStrategy,
				workdir,
			};
		}
		const check = await nativeExecOrThrow(
			sandbox,
			`if [ -e ${shellSingleQuote(`${workdir}/.git`)} ] && git -C ${shellSingleQuote(workdir)} rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo "git"; else echo "missing"; fi`,
			{ timeout: 5_000 },
		);
		const state = (check.stdout ?? "").trim();
		if (state === "git") {
			// A successful clone still needs the exclusive sync finalizer to
			// configure the checkout and remove its retained execution marker.
			// Keep wake scheduling that writer before native process evidence expires.
			if (execution?.state === "terminal") {
				return {
					branch,
					configured: true,
					executionId: execution.processId,
					executionState: "terminal",
					repoUrl: repo.repoUrl,
					status: "syncing",
					strategy: repoStrategy,
					workdir,
				};
			}
			return {
				branch,
				configured: true,
				repoUrl: repo.repoUrl,
				status: "updated",
				strategy: repoStrategy,
				workdir,
			};
		}
		if (execution?.state === "terminal") {
			return {
				branch,
				configured: true,
				error: `Cloudflare Sandbox clone ${execution.processId} exited successfully but ${workdir} is not a Git worktree`,
				executionId: execution.processId,
				executionState: "terminal",
				repoUrl: repo.repoUrl,
				status: "failed",
				strategy: repoStrategy,
				workdir,
			};
		}
		return {
			branch,
			configured: true,
			...(execution
				? {
						executionId: execution.processId,
						executionState: execution.state,
					}
				: { executionState: "missing" as const }),
			repoUrl: repo.repoUrl,
			status: "syncing",
			strategy: repoStrategy,
			workdir,
		};
	} catch (error) {
		return {
			branch,
			configured: true,
			repoUrl: repo.repoUrl,
			strategy: repoStrategy,
			workdir,
			...classifyRepoSyncError(repo.repoUrl, error),
		};
	}
}
