import type { WorkstationRepoStrategy } from "@tedix/api-contract/schemas/workstation-profile";
import {
	workstationExec,
	workstationExecutionStatus,
	withWorkstationObservationDeadline,
	type WorkstationExecResult,
	type WorkstationRuntimeBody,
} from "./computer-body";
import type { RepoSyncOptions, RepoSyncResult } from "./repo-sync";
import { shellSingleQuote } from "./repo-workdir";

const DEFAULT_REPO_STRATEGY = "clone" satisfies WorkstationRepoStrategy;

/**
 * Wall-clock budget enforced by Cloudflare Sandbox's retained execution for
 * the initial shallow clone. The caller never waits on this budget: it starts
 * or reattaches to the stable execution and returns `syncing` immediately.
 */
export const REPO_CLONE_TIMEOUT_MS = 20 * 60_000;

export function repoStrategyFromOptions(
	options: RepoSyncOptions,
): WorkstationRepoStrategy {
	return options.repoStrategy ?? DEFAULT_REPO_STRATEGY;
}

export function unsupportedRepoStrategyResult(input: {
	branch: string;
	repoUrl: string;
	strategy: WorkstationRepoStrategy;
	workdir: string;
}): RepoSyncResult {
	return {
		branch: input.branch,
		configured: true,
		error: `Repo strategy ${input.strategy} is not supported by the Cloudflare Sandbox workstation backend yet; use clone fallback`,
		repoUrl: input.repoUrl,
		status: "unsupported_strategy",
		strategy: input.strategy,
		workdir: input.workdir,
	};
}

export async function nativeExecOrThrow(
	sandbox: WorkstationRuntimeBody,
	command: string,
	options: { timeout?: number },
): Promise<WorkstationExecResult> {
	const result = await withWorkstationObservationDeadline(
		() => workstationExec(sandbox, command, options),
		{
			timeoutMs: options.timeout,
			operation: "repo sync command",
		},
	);
	if (
		result.exitCode !== 0 ||
		result.timedOut ||
		result.signal !== undefined ||
		result.truncated
	) {
		const detail = result.stderr || result.stdout || "no output";
		const timeoutHint = result.timedOut
			? " (command timed out; Sandbox observation completed successfully)"
			: "";
		throw new Error(
			`Cloudflare Sandbox command failed with exitCode=${result.exitCode}${timeoutHint}: ${command}\n${detail}`,
		);
	}
	return result;
}

type RepoCloneExecution = {
	branch: string;
	processId: string;
	repoUrl: string;
	startedAt: string;
};

export function repoCloneExecutionPath(workdir: string): string {
	return `${workdir}.sync-process.json`;
}

async function readRepoCloneExecution(
	sandbox: WorkstationRuntimeBody,
	workdir: string,
): Promise<RepoCloneExecution | null> {
	try {
		const result = await nativeExecOrThrow(
			sandbox,
			`cat ${shellSingleQuote(repoCloneExecutionPath(workdir))} 2>/dev/null || { [ ! -e ${shellSingleQuote(repoCloneExecutionPath(workdir))} ] || exit 1; }`,
			{ timeout: 5_000 },
		);
		const raw = (result.stdout ?? "").trim();
		if (!raw) return null;
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object")
			throw new Error("Invalid clone launch identity");
		const record = parsed as Partial<RepoCloneExecution>;
		return typeof record.branch === "string" &&
			typeof record.processId === "string" &&
			typeof record.repoUrl === "string" &&
			typeof record.startedAt === "string"
			? (record as RepoCloneExecution)
			: (() => {
					throw new Error("Invalid clone launch identity");
				})();
	} catch (error) {
		throw new Error("Clone launch identity unavailable", { cause: error });
	}
}

export async function observeRepoCloneExecution(
	sandbox: WorkstationRuntimeBody,
	input: { branch: string; repoUrl: string; workdir: string },
): Promise<
	| { processId: string; state: "admitting" | "running" }
	| {
			exitCode: number;
			processId: string;
			state: "terminal";
			stderr: string;
			stdout: string;
	  }
	| null
> {
	const execution = await readRepoCloneExecution(sandbox, input.workdir);
	if (!execution) return null;
	const status = await workstationExecutionStatus(
		sandbox,
		execution.processId,
		{ includeLogs: true },
	).catch(() => ({
		exitCode: null,
		found: false,
		running: false,
		stderr: "",
		stdout: "",
		timedOut: false,
		signal: undefined,
		terminal: false,
	}));
	if (execution.branch !== input.branch || execution.repoUrl !== input.repoUrl)
		throw new Error(
			"Prior clone repository identity changed; refusing replacement",
		);

	if (!status.found) {
		// An absent capability cannot prove whether a previously dispatched
		// clone is still writing. Keep its identity and refuse automatic replay.
		return { processId: execution.processId, state: "admitting" };
	}
	if (status.running || !status.terminal) {
		return { processId: execution.processId, state: "running" };
	}
	return {
		exitCode:
			status.timedOut || status.signal !== undefined
				? 1
				: (status.exitCode ?? 1),
		processId: execution.processId,
		state: "terminal",
		stderr: status.stderr ?? "",
		stdout: status.stdout ?? "",
	};
}

export function isGitCredentialUnavailableError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /fatal: could not read Username for 'https:\/\/github\.com'|authentication failed|repository not found/i.test(
		message,
	);
}

export function repoSyncErrorMarkerPath(workdir: string): string {
	return `${workdir}.sync-error.json`;
}
export async function readRepoSyncErrorMarker(
	sandbox: WorkstationRuntimeBody,
	workdir: string,
): Promise<{ at?: string; error?: string; status?: string } | null> {
	try {
		const result = await nativeExecOrThrow(
			sandbox,
			`cat ${shellSingleQuote(repoSyncErrorMarkerPath(workdir))} 2>/dev/null || true`,
			{ timeout: 5_000 },
		);
		const raw = (result.stdout ?? "").trim();
		if (!raw) return null;
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object") return null;
		return parsed as { at?: string; error?: string; status?: string };
	} catch {
		return null;
	}
}
