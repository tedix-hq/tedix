import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { detachedGitEnv } from "../../../scripts/oss/git-env";

export const LANE_MAIN_REF = "refs/remotes/origin/main";
export const isCommitObjectId = (value: string) =>
	/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);

/** How long a Git stopped at its time limit may still deliver its output. */
const GIT_DRAIN_MS = 5_000;

/**
 * Runs Git and returns its output. `execFile`'s own `timeout` closes the
 * output before it signals the process. On a busy Mac the limit passes before
 * the event loop sees a Git that already finished, and the read then succeeds
 * with an empty answer: a dirty checkout looks clean, a healthy repository
 * has no common directory. Here the limit only signals Git, so a finished one
 * keeps its answer and a running one still fails. The output is closed later,
 * for a child of Git that holds it open.
 */
export function runGit(
	args: string[],
	options: {
		timeout: number;
		maxBuffer?: number;
		cwd?: string;
		env?: NodeJS.ProcessEnv;
	},
): Promise<string> {
	const { timeout, ...rest } = options;
	return new Promise((resolve, reject) => {
		const child = execFile(
			"git",
			args,
			{
				maxBuffer: 16 * 1024 * 1024,
				env: detachedGitEnv(),
				...rest,
				encoding: "utf8",
			},
			(error, stdout) => {
				clearTimeout(timer);
				if (error) reject(error);
				else resolve(stdout);
			},
		);
		let timer = setTimeout(() => {
			child.kill();
			timer = setTimeout(() => {
				child.stdout?.destroy();
				child.stderr?.destroy();
			}, GIT_DRAIN_MS);
		}, timeout);
	});
}

export async function gitOutput(repo: string, args: string[]): Promise<string> {
	const stdout = await runGit(["-C", repo, ...args], { timeout: 30_000 });
	return args.includes("-z") ? stdout : stdout.trim();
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
