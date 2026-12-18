import { spawnSync } from "node:child_process";
import { detachedGitEnv } from "../../../scripts/oss/git-env";

const MAX_GIT_STATUS_LINES = 50;

export interface LocalRepoContext {
	cwd: string;
	gitRoot?: string;
	head?: string;
	origin?: string;
	status?: string;
}

function runGit(args: string[], cwd: string): string | undefined {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: detachedGitEnv(),
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 2000,
		maxBuffer: 1024 * 1024,
	});
	if (result.error || result.status !== 0) return undefined;
	const text = result.stdout.trim();
	return text || undefined;
}

export function requireCommitCheckout(cwd = process.cwd()): void {
	if (!runGit(["rev-parse", "--show-toplevel"], cwd))
		throw new Error(
			"--commit requires a Git checkout. Run the command from a checkout that contains the commit.",
		);
}

/** Resolve a `--commit` value to a full commit SHA in the current checkout. */
export function resolveCommitFlag(value: string, cwd = process.cwd()): string {
	const trimmed = value.trim();
	requireCommitCheckout(cwd);

	// `^{commit}` rejects a tag or tree that happens to share the prefix, and
	// `--verify` makes an ambiguous short sha an error rather than a guess.
	const resolved = runGit(
		[
			"rev-parse",
			"--verify",
			"--quiet",
			"--end-of-options",
			`${trimmed}^{commit}`,
		],
		cwd,
	);
	if (resolved) return resolved;

	throw new Error(
		`--commit ${trimmed} does not resolve to a commit in this repository. ` +
			"A proof sha must name a real commit; pass the value from " +
			"`git rev-parse HEAD` (a short sha is fine, it will be expanded). " +
			"If the commit is genuinely elsewhere, run the command from a checkout " +
			"that contains it.",
	);
}

export function readLocalRepoContext(cwd = process.cwd()): LocalRepoContext {
	const gitRoot = runGit(["rev-parse", "--show-toplevel"], cwd);
	if (!gitRoot) return { cwd };
	return {
		cwd,
		gitRoot,
		head: runGit(["rev-parse", "--short", "HEAD"], cwd),
		origin: runGit(["remote", "get-url", "origin"], cwd),
		status: runGit(["status", "--short", "--branch"], cwd),
	};
}

function renderLocalRepoContext(context: LocalRepoContext): string {
	const lines = ["Local terminal context:", `- cwd: ${context.cwd}`];
	if (!context.gitRoot) {
		lines.push("- git: not inside a git worktree");
		return lines.join("\n");
	}
	lines.push(`- gitRoot: ${context.gitRoot}`);
	if (context.origin) lines.push(`- origin: ${context.origin}`);
	if (context.head) lines.push(`- head: ${context.head}`);
	if (context.status) {
		const statusLines = context.status.split("\n");
		const shown =
			statusLines.length > MAX_GIT_STATUS_LINES
				? MAX_GIT_STATUS_LINES - 1
				: statusLines.length;
		lines.push("- gitStatus:");
		lines.push(...statusLines.slice(0, shown).map((line) => `  ${line}`));
		if (shown < statusLines.length)
			lines.push(`  +${statusLines.length - shown} more`);
	}
	return lines.join("\n");
}

export function appendLocalRepoContext(content: string, cwd = process.cwd()) {
	const rendered = renderLocalRepoContext(readLocalRepoContext(cwd));
	return `${content.trim()}\n\n${rendered}`;
}
