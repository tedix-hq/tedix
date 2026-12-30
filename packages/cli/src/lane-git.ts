import { heavyCommand } from "./utility-clamp";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { PublishTimeout } from "../../../scripts/dev/push-timeout";
import { detachedGitEnv } from "../../../scripts/oss/git-env";

export const LANE_MAIN_REF = "refs/remotes/origin/main";
export const isCommitObjectId = (value: string) =>
	/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);

/** How long a Git stopped at its time limit may still deliver its output. */
const GIT_DRAIN_MS = 5_000;

const publishBudget = new AsyncLocalStorage<{
	started: number;
	limit: number;
	log: (message: string) => void;
}>();

export function withPublishBudget<T>(
	operation: () => T,
	log: (message: string) => void,
	limit = 8 * 60_000,
): T {
	return publishBudget.run(
		{ started: performance.now(), limit, log },
		operation,
	);
}

export function publishTimeLeft(step: string, limit = Infinity): number {
	const budget = publishBudget.getStore();
	if (!budget) return limit;
	const elapsed = performance.now() - budget.started;
	const left = budget.limit - elapsed;
	if (left <= 0)
		throw new PublishTimeout(
			`Publishing before ${step}`,
			elapsed,
			budget.limit,
		);
	return Math.min(limit, Math.ceil(left));
}

/** Only for a wait with no side effects, such as waiting for a lock predecessor. */
export async function waitWithinPublishBudget<T>(
	step: string,
	wait: Promise<T>,
) {
	if (!publishBudget.getStore()) return wait;
	const limit = publishTimeLeft(step);
	const started = performance.now();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			wait,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new PublishTimeout(step, performance.now() - started, limit),
						),
					limit,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function gitStep(args: string[]) {
	let i = 0;
	while (args[i] === "-C" || args[i] === "-c") i += 2;
	const command = args[i]!;
	const detail = args[i + 1];
	return {
		step: `git ${command}${detail?.startsWith("-") ? ` ${detail}` : ""}`,
		read:
			["rev-parse", "rev-list", "status", "show", "log", "merge-base"].includes(
				command,
			) ||
			(command === "remote" && detail === "get-url"),
	};
}

/**
 * Runs Git and returns its output. `execFile`'s own `timeout` closes the
 * output before it signals the process. On a busy Mac the limit passes before
 * the event loop sees a Git that already finished, and the read then succeeds
 * with an empty answer: a dirty checkout looks clean, a healthy repository
 * has no common directory. Here the limit only signals Git, so a finished one
 * keeps its answer and a running one still fails. The first signal lets Git
 * remove its lock files, such as `index.lock`, which would block every later
 * Git there. A Git that ignores it is killed later, and the output is closed
 * for a child of Git that holds it open.
 */
export async function runGit(
	args: string[],
	options: Parameters<typeof runGitOnce>[1],
): Promise<string> {
	const { step, read } = gitStep(args);
	const budget = publishBudget.getStore();
	const run = (timeout: number) =>
		runGitOnce(
			args,
			{
				...options,
				timeout: publishTimeLeft(step, timeout),
				...(budget && read
					? { env: { ...detachedGitEnv(options.env), GIT_OPTIONAL_LOCKS: "0" } }
					: {}),
			},
			step,
		);
	try {
		return await run(options.timeout);
	} catch (error) {
		if (!budget || !read || !(error instanceof PublishTimeout)) throw error;
		budget.log(`${error.message}; trying this read again`);
		return run(options.timeout * 3);
	}
}

function runGitOnce(
	args: string[],
	options: {
		timeout: number;
		maxBuffer?: number;
		cwd?: string;
		env?: NodeJS.ProcessEnv;
	},
	step: string,
): Promise<string> {
	const { timeout, ...rest } = options;
	return new Promise((resolve, reject) => {
		const started = performance.now();
		let timeoutError: PublishTimeout | undefined;
		const child = execFile(
			...heavyCommand("git", args, rest),
			{
				maxBuffer: 16 * 1024 * 1024,
				env: detachedGitEnv(),
				...rest,
				encoding: "utf8",
			},
			(error, stdout) => {
				clearTimeout(timer);
				if (error) reject(timeoutError ?? error);
				else resolve(stdout);
			},
		);
		let timer = setTimeout(() => {
			// A process that already exited can still have buffered output.
			if (child.kill())
				timeoutError = new PublishTimeout(
					step,
					performance.now() - started,
					timeout,
				);
			timer = setTimeout(() => {
				child.kill("SIGKILL");
				child.stdout?.destroy();
				child.stderr?.destroy();
				reject(
					timeoutError ??
						new PublishTimeout(step, performance.now() - started, timeout),
				);
			}, GIT_DRAIN_MS);
		}, timeout);
	});
}

export async function gitOutput(repo: string, args: string[]): Promise<string> {
	const stdout = await runGit(["-C", repo, ...args], { timeout: 30_000 });
	return args.includes("-z") ? stdout : stdout.trim();
}

async function gitPredicate(repo: string, args: string[]): Promise<boolean> {
	try {
		await gitOutput(repo, args);
		return true;
	} catch (error) {
		if ((error as { code?: unknown }).code === 1) return false;
		throw error;
	}
}

export function gitCommitExists(repo: string, sha: string): Promise<boolean> {
	return gitPredicate(repo, [
		"rev-parse",
		"--verify",
		"--quiet",
		`${sha}^{commit}`,
	]);
}

export function gitIsAncestor(
	repo: string,
	sha: string,
	of: string,
): Promise<boolean> {
	return gitPredicate(repo, ["merge-base", "--is-ancestor", sha, of]);
}

/**
 * What an interrupted run left in its checkout since `baseCommit`: its
 * commits and changed files, committed or not. The next session there reads
 * it in its brief. Empty when Git cannot say.
 */
export async function checkoutProgress(
	repo: string,
	baseCommit: string | undefined,
): Promise<string> {
	// Git otherwise searches parent folders and reports their history.
	if (!baseCommit || !existsSync(join(repo, ".git"))) return "";
	const list = (lines: string, limit: number) => {
		const rows = lines ? lines.split("\n") : [];
		return rows.length > limit
			? [...rows.slice(0, limit), `and ${rows.length - limit} more`]
			: rows;
	};
	try {
		const [commits, changed, untracked] = await Promise.all([
			gitOutput(repo, ["log", "--format=%h %s", `${baseCommit}..HEAD`]),
			gitOutput(repo, ["diff", "--name-only", baseCommit]),
			gitOutput(repo, ["ls-files", "--others", "--exclude-standard"]),
		]);
		const files = list([changed, untracked].filter(Boolean).join("\n"), 30);
		return [
			`Commits since ${baseCommit.slice(0, 12)}: ${list(commits, 20).join("; ") || "none"}.`,
			`Changed files, committed or not: ${files.join(", ") || "none"}.`,
		].join(" ");
	} catch {
		return "";
	}
}

// More specific paths precede their owning package.
const taskAreas = [
	[
		/^apps\/api\/src\/(?:rpc\/routers\/(?:work-items|tool-choice|routing-mode)|services\/work-task-features)/,
		"work-runners",
	],
	[/^packages\/cli\/src\/(?:lane-|runner-)/, "work-runners"],
	[/^apps\/(?:os|hub)\//, "tedix-os"],
	[/^(?:apps\/api|packages\/api-contract)\//, "api"],
	[/^packages\/db\//, "database"],
	[/^apps\/tedi-runtime\//, "tedi-runtime"],
	[/^apps\/(?:mcp|gateway)\//, "mcp-gateway"],
	[/^(?:packages\/cli|plugins)\//, "cli-plugins"],
] as const;

export async function laneCommitChanges(repo: string, commits: string[]) {
	if (!commits.length) return null;
	try {
		const files = new Set<string>();
		let linesAdded = 0,
			linesDeleted = 0;
		let binary = false;
		for (const sha of new Set(commits)) {
			const stats = await gitOutput(repo, [
				"diff-tree",
				"--root",
				"--first-parent",
				"-m",
				"--no-commit-id",
				"--numstat",
				"-z",
				"-r",
				"--no-renames",
				sha,
			]);
			for (const line of stats.split("\0").filter(Boolean)) {
				const [added, deleted, ...name] = line.split("\t");
				files.add(name.join("\t"));
				if (added === "-" || deleted === "-") binary = true;
				else {
					linesAdded += Number(added);
					linesDeleted += Number(deleted);
				}
			}
		}
		const areas = new Set(
			[...files].flatMap((path) => {
				const area = taskAreas.find(([pattern]) => pattern.test(path))?.[1];
				return area ? [area] : [];
			}),
		);
		return {
			area:
				areas.size === 0 && files.size
					? "other"
					: areas.size === 1
						? [...areas][0]
						: null,
			areaCount: areas.size,
			commitShas: [...new Set(commits)],
			filesChanged: files.size,
			linesAdded: binary ? null : linesAdded,
			linesDeleted: binary ? null : linesDeleted,
		};
	} catch {
		// A missing local commit leaves change counts unknown.
		return null;
	}
}

export async function gitSucceeds(
	repo: string,
	args: string[],
): Promise<boolean> {
	try {
		await promisify(execFile)("git", ["-C", repo, ...args], {
			encoding: "utf8",
			timeout: 10_000,
			maxBuffer: 16 * 1024 * 1024,
			env: detachedGitEnv(),
		});
		return true;
	} catch {
		return false;
	}
}

// Lock folders and stamps live here. A relative or empty answer would
// otherwise resolve against the process folder, the user's home for a
// runner, and leave `tedix-*-lock` folders there.
export async function gitCommonDir(repo: string): Promise<string> {
	const common = await gitOutput(repo, [
		"rev-parse",
		"--path-format=absolute",
		"--git-common-dir",
	]);
	if (!common) throw new Error(`Git reported no common directory for ${repo}`);
	return resolve(repo, common);
}

/**
 * False only when Git says the checkout has no commit in common with
 * `origin/main`: main's history was replaced after the checkout was made.
 * Work resumed there would be rebased onto the new history and could publish
 * the replaced commits again. A folder that is no checkout counts as sharing.
 */
export async function sharesHistoryWithMain(repo: string): Promise<boolean> {
	try {
		await promisify(execFile)(
			"git",
			["-C", repo, "merge-base", "HEAD", "refs/remotes/origin/main"],
			{ encoding: "utf8", timeout: 30_000 },
		);
		return true;
	} catch (error) {
		return (error as { code?: unknown }).code !== 1;
	}
}

/**
 * True when Git left the checkout inside an unfinished operation — a
 * cherry-pick, merge, revert or rebase recorded in its own git metadata.
 * A retained checkout like that is kept for inspection rather than reused:
 * resuming inside it hands the new run another run's conflict state, and
 * clearing that state would rewrite the retained checkout's Git metadata.
 */
export async function laneCheckoutInterrupted(repo: string): Promise<boolean> {
	try {
		const gitDir = await gitOutput(repo, ["rev-parse", "--absolute-git-dir"]);
		return [
			"CHERRY_PICK_HEAD",
			"MERGE_HEAD",
			"REVERT_HEAD",
			"REBASE_HEAD",
			"rebase-merge",
			"rebase-apply",
		].some((name) => existsSync(join(gitDir, name)));
	} catch {
		return false;
	}
}
