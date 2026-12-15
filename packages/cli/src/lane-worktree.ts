import { isRecord } from "@tedix/api-contract/utils/is-record";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import { kernelProcessCwd, kernelProcessTable } from "./process-facts";
import { beginFileLock } from "./local-file-lock";
import { runFolderSettled } from "./lane-run-guard";
import { leaseMayBeLive } from "./lane-dispatch-skips";
import { runDependencySeedJob } from "./lane-dependency-seed-job";
import { tedixConfigDir } from "./lane-retention-config";
import {
	type Receipt,
	readLaneReceipts,
	retainsInterruptedWork,
	retryableCheckoutOutcome,
} from "./lane-receipts";

/**
 * Below this much free disk under the dispatcher directory no new Work is
 * admitted. Measured on 15 Dec 2026, a new run's checkout takes 1.1 GB of
 * tracked files; its dependency folders are APFS clones of a shared seed and
 * a type-check adds about 16 MB. 50 GB leaves room for dozens of new runs
 * plus macOS's own working space. Retention keeps a headroom above it.
 */
export const MIN_FREE_DISK_BYTES = 50_000_000_000;
/**
 * Retained checkouts under `runs/` stay below this ceiling once their runs
 * settle; `--checkout-cap-gb` or `TEDIX_LANE_CHECKOUT_CAP_GB` overrides it.
 */
export const DEFAULT_LANE_CHECKOUT_CAP_BYTES = 10 * 1024 ** 3;
// Provisioning locks a UUID-named worktree before moving it into place.
export const RUN_CHECKOUT_NAME =
	/^(?:repo(?:-\d+)?|lane-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
/**
 * A checkout whose cleanup was refused is tried again after this long, and
 * each further refusal doubles the wait up to the ceiling. A refusal rarely
 * changes within minutes and every try costs a full `git status` of the
 * checkout, which kept a core busy across a hundred retained checkouts.
 */
export const CLEANUP_RETRY_MS = 2 * 60_000;
export const CLEANUP_RETRY_CEILING_MS = 10 * 60_000;
/**
 * A run in progress is measured again at most this often. A finished run is
 * measured once and again only when its directory or receipt changes.
 */
export const LIVE_RUN_SIZE_MS = 60 * 60_000;
export const alive = (pid: number) => {
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
};

/**
 * What a new try of the same Work revision keeps from the receipt it
 * replaces: the checkout an earlier run left and the commits in it that are
 * not on `origin/main`. A try can end before it gets a checkout of its own (a
 * hold, a refused admission, a failed read); the receipt it saved then named
 * no checkout, so finished commits stayed in a folder no later run was told
 * about.
 */
export function retainedCheckout(
	directory: string,
	candidate: { id: string; version: number },
	previous?: Receipt,
	hasRepository = (repo: string) => existsSync(join(repo, ".git")),
): Pick<
	Receipt,
	| "repo"
	| "baseCommit"
	| "unpushedCommits"
	| "unpushedCommented"
	| "unpushedReason"
	| "retainedAttemptId"
> {
	if (
		previous?.itemId !== candidate.id ||
		previous.version !== candidate.version ||
		!previous.repo ||
		!resolve(previous.repo).startsWith(resolve(directory, "runs") + sep) ||
		!existsSync(previous.repo) ||
		(!previous.repoFree && !hasRepository(previous.repo))
	)
		return {};
	return {
		repo: previous.repo,
		baseCommit: previous.baseCommit,
		unpushedCommits: previous.unpushedCommits,
		unpushedCommented: previous.unpushedCommented,
		unpushedReason: previous.unpushedReason,
		retainedAttemptId: previous.attemptId ?? previous.retainedAttemptId,
	};
}

/**
 * Records why a finished run left commits off origin/main, in the run's own
 * words, and returns the line its settlement note starts with. Commits the
 * settlement proved landed no longer count.
 */
export function recordUnlandedCommits(receipt: Receipt): string {
	const landed = new Set(receipt.commits ?? []);
	const commits = (receipt.unpushedCommits ?? []).filter(
		(sha) => !landed.has(sha),
	);
	if (!receipt.repo || !commits.length) {
		delete receipt.unpushedReason;
		return "";
	}
	const result = receipt.laneResult;
	const reason =
		result?.outcome === "incomplete"
			? result.remaining
			: result?.outcome === "deferred"
				? result.reason
				: result?.outcome === "landed_unverified"
					? result.unverified
					: receipt.outcome === "expired"
						? "The runner lost contact before it pushed."
						: (receipt.missingResultPushRefusal ??
							"The run ended without saying why.");
	receipt.unpushedReason = /[.!?]$/.test(reason) ? reason : `${reason}.`;
	return `Unlanded: ${commits.length} commit${commits.length === 1 ? " is" : "s are"} not on origin/main (${commits.slice(0, 5).join(", ")}${commits.length > 5 ? ` and ${commits.length - 5} more` : ""}), kept in ${receipt.repo}. Reason: ${receipt.unpushedReason}\n`;
}

export function retainedLaneWorktree(
	directory: string,
	itemId: string,
	history: Array<{
		id: string;
		outcome: string | null;
		expiresAt?: string | null;
		externalSessionKey?: string | null;
		metadata?: Record<string, unknown> | null;
	}>,
	onMissing?: (repo: string, attemptId: string, sourceRepo?: string) => void,
	hasRepository = (repo: string) => existsSync(join(repo, ".git")),
) {
	// A rejected Attempt is a run that ended incomplete (its push refused, a
	// write denied): its checkout and session hold that work for the retry.
	const reusable = new Set(
		history
			.filter(
				(row) =>
					retryableCheckoutOutcome(row.outcome) ||
					(row.outcome === "cancelled" && isRecord(row.metadata?.approvalWait)),
			)
			.map((row) => row.id),
	);
	const elapsed = new Map(
		history
			.filter((row) => !row.outcome && !leaseMayBeLive(row))
			.map((row) => [row.id, row.externalSessionKey]),
	);
	const { receipts, invalid } = readLaneReceipts(directory);
	const blocker = invalid.find((row) => row.workItemIds.includes(itemId));
	if (blocker) throw new Error(blocker.reason);
	const previous = receipts
		.filter((row) => {
			const attemptId = row.attemptId ?? row.retainedAttemptId;
			if (
				row.itemId !== itemId ||
				!attemptId ||
				(!reusable.has(attemptId) &&
					!(
						retainsInterruptedWork(row) &&
						elapsed.get(attemptId) === row.session
					)) ||
				!row.repo?.startsWith(join(directory, "runs") + sep)
			)
				return false;
			if (
				!existsSync(row.repo) ||
				(!row.repoFree && !hasRepository(row.repo))
			) {
				onMissing?.(row.repo, attemptId, row.sourceRepo);
				return false;
			}
			return true;
		})
		.sort((a, b) => b.version - a.version)[0];
	if (previous?.pid && alive(previous.pid))
		throw new Error(
			"The previous lane process group is still alive; its worktree cannot be reused",
		);
	return previous;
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

async function laneWorktreeInUse(destination: string): Promise<boolean> {
	try {
		const root = realpathSync(dirname(destination));
		// A known cwd match is enough to retain the checkout. Missing kernel
		// facts still need the complete lsof/ps probes before allowing removal.
		for (const row of kernelProcessTable() ?? []) {
			try {
				const cwd = kernelProcessCwd(row.pid);
				if (cwd === root || cwd?.startsWith(`${root}${sep}`)) return true;
			} catch {}
		}
		const options = {
			encoding: "utf8" as const,
			timeout: 5000,
			maxBuffer: 16 * 1024 * 1024,
		};
		const processes = await promisify(execFile)(
			"ps",
			["-axo", "pid=,ppid=,command="],
			options,
		).catch(() => undefined);
		if (!processes) return true;
		if (
			processes.stdout.includes(root) ||
			processes.stdout.includes(dirname(destination))
		)
			return true;
		const rows = processes.stdout
			.split("\n")
			.map((line) => line.match(/^\s*(\d+)\s+(\d+)\s/))
			.filter((row): row is RegExpMatchArray => Boolean(row));
		// A global cwd scan can exceed the cleanup test's entire five-second
		// budget on a busy runner. Lane children stay in this process tree.
		const descendants = new Set([process.pid]);
		for (let added = true; added;) {
			added = false;
			for (const row of rows) {
				const pid = Number(row[1]);
				if (!descendants.has(pid) && descendants.has(Number(row[2]))) {
					descendants.add(pid);
					added = true;
				}
			}
		}
		const cwds = await promisify(execFile)(
			"lsof",
			["-a", "-p", [...descendants].join(","), "-d", "cwd", "-Fn"],
			options,
		).catch((error: { stdout?: unknown }) =>
			// lsof exits nonzero when a snapshotted child ended, but its output for
			// the remaining live processes is still complete and usable.
			typeof error.stdout === "string" ? { stdout: error.stdout } : undefined,
		);
		if (!cwds?.stdout) return true;
		return cwds.stdout
			.split("\n")
			.some((line) => line === `n${root}` || line.startsWith(`n${root}${sep}`));
	} catch {
		return true;
	}
}

/**
 * Stops the dev servers and watchers an ended run left behind in its run
 * folder. They outlive the agent, are re-parented to init, and otherwise keep
 * a stale checkout "in use" forever: one runner held 45 GB this way. Only
 * processes whose parent is init and their descendants are stopped; when any
 * other process uses the folder, nothing is stopped. True when one was.
 */
async function stopLeakedRunProcesses(destination: string): Promise<boolean> {
	try {
		const root = realpathSync(dirname(destination));
		const listing = await promisify(execFile)(
			"ps",
			["-axo", "pid=,ppid=,command="],
			{ encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024 },
		);
		const rows = listing.stdout.split("\n").flatMap((line) => {
			const match = line.match(/^\s*(\d+)\s+(\d+)\s(.*)$/);
			return match
				? [
						{
							pid: Number(match[1]),
							ppid: Number(match[2]),
							command: match[3]!,
						},
					]
				: [];
		});
		const inside = (row: (typeof rows)[number]) => {
			if (row.command.includes(root)) return true;
			try {
				const cwd = kernelProcessCwd(row.pid);
				return cwd === root || !!cwd?.startsWith(`${root}${sep}`);
			} catch {
				return false;
			}
		};
		const leaked = new Set(
			rows
				.filter(
					(row) => row.ppid === 1 && row.pid !== process.pid && inside(row),
				)
				.map((row) => row.pid),
		);
		for (let added = leaked.size > 0; added;) {
			added = false;
			for (const row of rows)
				if (!leaked.has(row.pid) && leaked.has(row.ppid)) {
					leaked.add(row.pid);
					added = true;
				}
		}
		if (!leaked.size || rows.some((row) => !leaked.has(row.pid) && inside(row)))
			return false;
		const signal = (pid: number, name: NodeJS.Signals) => {
			try {
				process.kill(pid, name);
			} catch {}
		};
		const running = (pid: number) => {
			try {
				process.kill(pid, 0);
				return true;
			} catch (error) {
				return (error as NodeJS.ErrnoException).code !== "ESRCH";
			}
		};
		for (const pid of leaked) signal(pid, "SIGTERM");
		for (
			let waited = 0;
			waited < 5000 && [...leaked].some(running);
			waited += 250
		)
			await new Promise((done) => setTimeout(done, 250));
		for (const pid of leaked) if (running(pid)) signal(pid, "SIGKILL");
		return true;
	} catch {
		return false;
	}
}

/** How long a folder Git cannot read is kept before eviction deletes it. */
const STALE_CHECKOUT_MS = 60 * 60_000;

export function staleFolder(path: string): boolean {
	try {
		return Date.now() - statSync(path).mtimeMs > STALE_CHECKOUT_MS;
	} catch {
		return false;
	}
}

/** A checkout whose `.git` is missing or points at a removed registration. */
function lostGitDir(destination: string): boolean {
	try {
		const pointer = readFileSync(join(destination, ".git"), "utf8");
		const gitDir = pointer.match(/^gitdir: (.+)$/m)?.[1];
		return !gitDir || !existsSync(gitDir);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

/** Where the work of an evicted checkout is saved in the source repository. */
export function evictedLaneRef(destination: string): string {
	return `refs/lane-evicted/${basename(dirname(destination))}/${basename(destination)}`;
}

export async function evictedLaneWork(
	source: string,
	destination: string,
): Promise<string | undefined> {
	const ref = evictedLaneRef(destination);
	return (await gitSucceeds(source, [
		"rev-parse",
		"--verify",
		"--quiet",
		`${ref}^{commit}`,
	]))
		? ref
		: undefined;
}

const EVICTION_IDENTITY = [
	"-c",
	"user.name=Tedix runner",
	"-c",
	"user.email=runner@tedix.invalid",
	"-c",
	"commit.gpgsign=false",
];

/**
 * Git registers the canonical path, so a folder that is gone is compared
 * through its parent's realpath to match the recorded entry.
 */
function canonicalPath(path: string): string {
	if (existsSync(path)) return realpathSync(path);
	const parent = dirname(path);
	return existsSync(parent)
		? join(realpathSync(parent), basename(path))
		: resolve(path);
}

/**
 * Saves the files of a folder that lost its Git registration as one snapshot
 * commit on top of `origin/main`, under the same ref an evicted checkout uses.
 * A half-made checkout holds nothing but files `origin/main` already has, and
 * then no ref is written. False means the files could not be saved.
 */
async function saveLostCheckout(
	source: string,
	destination: string,
): Promise<boolean> {
	const scratch = mkdtempSync(join(tmpdir(), "tedix-lane-evict-"));
	try {
		const gitDir = await gitOutput(source, ["rev-parse", "--absolute-git-dir"]);
		const main = "refs/remotes/origin/main";
		const git = async (args: string[]) =>
			(
				await promisify(execFile)(
					"git",
					[
						...EVICTION_IDENTITY,
						`--git-dir=${gitDir}`,
						`--work-tree=${destination}`,
						...args,
					],
					{
						cwd: destination,
						encoding: "utf8",
						timeout: 5 * 60_000,
						maxBuffer: 64 * 1024 * 1024,
						env: { ...process.env, GIT_INDEX_FILE: join(scratch, "index") },
					},
				)
			).stdout.trim();
		await git(["read-tree", main]);
		await git(["add", "--all"]);
		// Missing files alone are a deletion in progress or a checkout that
		// never finished: nothing a commit could bring back.
		if (
			!(await git([
				"diff-index",
				"--cached",
				"--name-only",
				"--diff-filter=d",
				main,
			]))
		)
			return true;
		const commit = await git([
			"commit-tree",
			await git(["write-tree"]),
			"-p",
			main,
			"-m",
			"Evicted checkout snapshot",
		]);
		await git(["update-ref", evictedLaneRef(destination), commit]);
		return true;
	} catch {
		return false;
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

/**
 * Removes a lane worktree when nothing in it is still the only copy of the
 * work: every change is already a deletion or ignored build output, HEAD has
 * no commit missing from `origin/main`, and no live process uses it.
 *
 * With `evict`, a checkout untouched for `STALE_CHECKOUT_MS` that still holds
 * work is removed too, after that work is saved in the source repository under
 * `refs/lane-evicted/<run>/<checkout>`: its commits, plus one snapshot commit
 * of its uncommitted files. Agents leave scratch files behind and a rebased
 * commit never matches `origin/main`, so without this a full disk had nothing
 * it was allowed to remove. A folder that old which Git no longer knows is
 * deleted after its files are saved the same way. `"terminal"` skips the age
 * delay after an Attempt ends; process and foreign-lock protection still apply.
 * `"pressure"` evicts like `true` but also takes a checkout kept for a retry.
 *
 * A checkout whose folder is already gone counts as removed: only its
 * registration is released, so the path is free for the next run.
 */
export async function cleanupLaneWorktree(
	source: string,
	destination: string,
	inUse: (
		destination: string,
	) => boolean | Promise<boolean> = laneWorktreeInUse,
	evict: boolean | "terminal" | "pressure" = false,
	refused: (reason: string) => void = () => {},
	preserve?: () => Promise<unknown>,
): Promise<boolean> {
	let failure = "";
	const canRemove = () => {
		if (runFolderSettled(dirname(destination), evict === "pressure"))
			return true;
		refused("run settlement is not confirmed");
		return false;
	};
	if (!canRemove()) return false;
	const run = async (repo: string, args: string[], timeout = 10_000) => {
		try {
			return await promisify(execFile)("git", ["-C", repo, ...args], {
				encoding: "utf8",
				timeout,
				maxBuffer: 16 * 1024 * 1024,
				env: detachedGitEnv(),
			});
		} catch (error) {
			const { killed, stderr } = error as { killed?: boolean; stderr?: string };
			failure = killed
				? `git ${args[0]} timed out after 10 s`
				: (stderr?.trim().split("\n")[0] ?? String(error)).slice(0, 200);
			return undefined;
		}
	};
	// A checkout with no receipt can still belong to a secondary source.
	// Use its common directory so removal works without its run-local gitdir.
	if (existsSync(join(destination, ".git"))) {
		const paths = await run(destination, [
			"rev-parse",
			"--path-format=absolute",
			"--git-common-dir",
			"--git-dir",
		]);
		const [common, gitDir] = paths?.stdout.trimEnd().split("\n") ?? [];
		if (common && gitDir && common !== gitDir) source = common;
	}
	const registration = async () => {
		const list = await run(source, ["worktree", "list", "--porcelain", "-z"]);
		if (!list) return undefined;
		const target = canonicalPath(destination);
		const entries = list.stdout.split("\0\0").map((block) => block.split("\0"));
		const index = entries.findIndex(
			(lines) =>
				lines[0]?.startsWith("worktree ") &&
				canonicalPath(lines[0].slice("worktree ".length)) === target,
		);
		return {
			// The first entry is the main working tree, never a run checkout.
			linked: index > 0,
			lock: entries[index]?.find(
				(line) => line === "locked" || line.startsWith("locked "),
			),
		};
	};
	// Eviction of a stale checkout first stops what an ended run leaked.
	const stillInUse = async () =>
		(await inUse(destination)) &&
		!(
			evict &&
			inUse === laneWorktreeInUse &&
			staleFolder(destination) &&
			(await stopLeakedRunProcesses(destination)) &&
			!(await inUse(destination))
		);
	if (!existsSync(destination)) {
		const registered = await registration();
		// A lock someone else placed keeps its registration.
		if (dispatcherLock(registered?.lock))
			await run(source, ["worktree", "unlock", canonicalPath(destination)]);
		await withLaneWorktreeLock(source, "worktree prune", () =>
			run(source, ["worktree", "prune"]),
		);
		return true;
	}
	// Directory-level untracked entries keep the output small when a failed
	// removal left `.gitignore` or other tracked files missing: with `all`,
	// every file of `node_modules` was listed, the output passed the buffer
	// and the checkout was refused as unreadable on every later try. A busy
	// Mac also needs more than 10 s for the walk.
	const status = await run(
		destination,
		[
			"status",
			"--porcelain",
			"-z",
			"--untracked-files=normal",
			"--ignored=matching",
			"--ignore-submodules=none",
		],
		90_000,
	);
	const head = await run(destination, ["rev-parse", "HEAD"]);
	if (!status || !head) {
		if (
			!evict ||
			(evict !== "terminal" && !staleFolder(destination)) ||
			!lostGitDir(destination)
		) {
			refused(`git cannot read the checkout: ${failure}`);
			return false;
		}
		if (await stillInUse()) {
			refused("a process still uses the checkout");
			return false;
		}
		if (!(await saveLostCheckout(source, destination))) {
			refused("saving the files of a checkout Git no longer knows failed");
			return false;
		}
		if (!canRemove()) return false;
		await rm(destination, { recursive: true, force: true });
		// The registration of a half-deleted checkout may outlive its folder.
		await withLaneWorktreeLock(source, "worktree prune", () =>
			run(source, ["worktree", "prune"]),
		);
		return true;
	}
	const changes = status.stdout.split("\0").filter(
		(line) =>
			line &&
			// A removal that stopped partway can leave `.gitignore` deleted, which
			// turns installed dependencies into untracked folders.
			!(
				(line.startsWith("?? ")
					? /(?:^|\/)node_modules\/$/.test(line.slice(3))
					: line.startsWith("!! ")) &&
				/(?:^|\/)(?:node_modules|dist|build|out|coverage|storybook-static|\.cache|\.output|\.wrangler|\.cloudflare|\.astro|\.turbo|\.next|\.svelte-kit)\/|\.tsbuildinfo$/.test(
					line.slice(3),
				)
			),
	);
	// A tree whose only changes are deletions holds nothing a commit could
	// still save; such checkouts are left behind by interrupted removals.
	const emptied = changes.every((line) => /^(?: D|D )/.test(line));
	// A terminal Attempt cannot resume; preserve its work without an age delay.
	const evictable = evict && (evict === "terminal" || staleFolder(destination));
	if (!emptied && !evictable) {
		refused(
			evict
				? "holds uncommitted files and changed under the last hour"
				: "holds uncommitted files",
		);
		return false;
	}
	// Recording a SHA on Work does not preserve the commit's Git objects.
	const unpushed = await run(destination, [
		"rev-list",
		head.stdout.trim(),
		"--not",
		"refs/remotes/origin/main",
	]);
	if (!unpushed) {
		refused("git rev-list failed");
		return false;
	}
	const holdsWork = !emptied || !!unpushed.stdout.trim();
	if (holdsWork && !evictable) {
		refused("holds unpushed commits");
		return false;
	}
	if (await stillInUse()) {
		refused("a process still uses the checkout");
		return false;
	}
	const registered = await registration();
	if (!registered) {
		refused("git worktree list failed");
		return false;
	}
	const { lock, linked } = registered;
	if (beingPrepared(lock)) {
		refused("a process is still preparing the checkout");
		return false;
	}
	// Deleting the folder replaces `git worktree remove`, which refused a
	// folder that is not a linked worktree of this source.
	if (!linked) {
		refused("not a registered worktree of the source");
		return false;
	}
	// A lock someone else placed keeps the checkout; only release our own.
	if (lock && !dispatcherLock(lock)) {
		refused("locked by someone else");
		return false;
	}
	if (holdsWork) {
		try {
			await preserve?.();
		} catch (error) {
			refused(`creating a restore point failed: ${(error as Error).message}`);
			return false;
		}
		// Ignored files such as generated local config count as changes but
		// `add` stages none of them; with nothing staged there is no commit to
		// make, and `commit` failing on that had kept such checkouts forever.
		if (
			!emptied &&
			(!(await run(destination, [
				"add",
				"--all",
				"--",
				".",
				":(exclude,glob)**/node_modules/**",
			])) ||
				(!(await run(destination, ["diff", "--cached", "--quiet"])) &&
					!(await run(destination, [
						...EVICTION_IDENTITY,
						"commit",
						"--no-verify",
						"--quiet",
						"--message",
						"Evicted checkout snapshot",
					]))))
		) {
			refused("snapshot commit failed");
			return false;
		}
		const saved = await run(destination, ["rev-parse", "HEAD"]);
		if (
			!saved ||
			!(await run(source, [
				"update-ref",
				evictedLaneRef(destination),
				saved.stdout.trim(),
			]))
		) {
			refused("saving the work as a Git ref failed");
			return false;
		}
	}
	if (
		lock !== undefined &&
		(await run(source, ["worktree", "unlock", destination])) === undefined
	) {
		refused("git worktree unlock failed");
		return false;
	}
	// `git worktree remove` of a multi-GB checkout took minutes. Everything
	// worth keeping is saved above, so delete the folder directly, without a
	// lock, and drop its registration with one prune. Retries cover a leaked
	// installer that recreates ignored files during removal.
	try {
		if (!canRemove()) {
			if (lock !== undefined)
				await run(source, lockLaneWorktreeArgs(destination));
			return false;
		}
		try {
			await runDependencySeedJob(
				"recycle",
				destination,
				tedixConfigDir(process.env),
			);
		} catch {}
		// Deleting a checkout file by file takes minutes, and a runner restart in
		// that time left a half-deleted checkout that Git could no longer read.
		// One rename takes it out of the checkout path at once; a folder left by
		// an interrupted delete is a `repo.orphan-*` the run sweep removes.
		const removing = join(
			dirname(destination),
			`repo.orphan-removed-${Date.now()}`,
		);
		renameSync(destination, removing);
		await rm(removing, { recursive: true, force: true, maxRetries: 3 });
	} catch {
		if (lock !== undefined && existsSync(destination))
			await run(source, lockLaneWorktreeArgs(destination));
		refused("removing the checkout folder failed");
		return false;
	}
	await withLaneWorktreeLock(source, "worktree prune", () =>
		run(source, ["worktree", "prune"]),
	);
	return true;
}

/**
 * Lane workers follow the repository's worktree-closeout guide, which removes
 * a landed checkout. The dispatcher still needs it to collect proof, so it
 * holds a Git lock that plain `git worktree remove` refuses until
 * `cleanupLaneWorktree` releases it.
 */
const LANE_WORKTREE_LOCK_REASON =
	"Tedix dispatcher checkout: removed by the dispatcher after it collects proof";
const LANE_MAIN_REF = "refs/remotes/origin/main";
const isCommitObjectId = (value: string) =>
	/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);

/**
 * While a checkout is being provisioned its UUID-named folder is locked with
 * the owning process id. Between `worktree add` and `worktree move` the folder
 * is a clean tree no process uses, and cleanup used to remove its registration
 * there, so the move failed with "is not a working tree".
 */
const LANE_STAGING_LOCK_PREFIX =
	"Tedix dispatcher checkout: being prepared by pid ";

function processRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/** The process preparing the checkout a `git worktree list` lock names. */
function stagingLockOwner(lock: string | undefined): number | undefined {
	const match = lock?.match(/^locked (.*) (\d+)$/);
	return match?.[1] === LANE_STAGING_LOCK_PREFIX.trimEnd()
		? Number(match[2])
		: undefined;
}

/** A lock the dispatcher placed whose holder is finished. */
function dispatcherLock(lock: string | undefined): boolean {
	if (lock === `locked ${LANE_WORKTREE_LOCK_REASON}`) return true;
	const owner = stagingLockOwner(lock);
	return owner !== undefined && !processRunning(owner);
}

/** A checkout some live process is still provisioning. */
function beingPrepared(lock: string | undefined): boolean {
	const owner = stagingLockOwner(lock);
	return owner !== undefined && processRunning(owner);
}

/**
 * A lane worker that deletes its checkout folder leaves a registration the
 * run sweep never revisits, and the dispatcher's lock keeps `worktree prune`
 * from dropping it. Release our lock on every registration whose folder is
 * gone, then prune. Call it inside `withLaneWorktreeLock`.
 */
async function pruneLaneWorktrees(source: string): Promise<void> {
	const orphaned = (
		await gitOutput(source, ["worktree", "list", "--porcelain", "-z"])
	)
		.split("\0\0")
		.map((entry) => entry.split("\0"))
		.filter((lines) =>
			dispatcherLock(lines.find((line) => line.startsWith("locked "))),
		)
		.map((lines) => lines[0]?.slice("worktree ".length) ?? "")
		.filter((path) => path && !existsSync(path));
	for (const path of orphaned)
		await gitSucceeds(source, ["worktree", "unlock", path]);
	await gitOutput(source, ["worktree", "prune"]);
}

function lockLaneWorktreeArgs(destination: string): string[] {
	return [
		"worktree",
		"lock",
		"--reason",
		LANE_WORKTREE_LOCK_REASON,
		destination,
	];
}

export async function gitOutput(repo: string, args: string[]): Promise<string> {
	const result = await promisify(execFile)("git", ["-C", repo, ...args], {
		encoding: "utf8",
		timeout: 30_000,
		maxBuffer: 16 * 1024 * 1024,
	});
	return result.stdout.trim();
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
				"-r",
				"--no-renames",
				sha,
			]);
			for (const line of stats.split("\n").filter(Boolean)) {
				const [added, deleted, ...name] = line.split("\t");
				files.add(name.join("\t"));
				if (added === "-" || deleted === "-") binary = true;
				else {
					linesAdded += Number(added);
					linesDeleted += Number(deleted);
				}
			}
		}
		return {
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

const LOCK_HOLDER_FILE = "holder";

/** Who holds a Git directory lock, as written by the holder. */
interface LockHolder {
	pid: number;
	operation: string;
	startedAt: string;
}

function readLockHolder(lockDir: string): LockHolder | undefined {
	try {
		const holder = JSON.parse(
			readFileSync(join(lockDir, LOCK_HOLDER_FILE), "utf8"),
		);
		return isRecord(holder) &&
			typeof holder.pid === "number" &&
			typeof holder.operation === "string" &&
			typeof holder.startedAt === "string"
			? (holder as unknown as LockHolder)
			: undefined;
	} catch {
		return undefined;
	}
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function describeLockHolder(holder: LockHolder): string {
	return `pid ${holder.pid} ${holder.operation} since ${holder.startedAt}`;
}

/** Reports a lock wait and, if another process held it, the longest holder seen. */
type LockWaited = (ms: number, holder?: string) => void;

/** Holds at least this long are logged with the operation that held it. */
const LONG_LOCK_HOLD_MS = 2_000;

/** The last in-process waiter for each Git directory lock. */
const inProcessGitDirLocks = new Map<string, Promise<void>>();

async function withGitDirLock<T>(
	source: string,
	name: string,
	operationName: string,
	operation: () => Promise<T>,
	waited?: LockWaited,
): Promise<T> {
	const started = Date.now();
	const lockDir = join(await gitCommonDir(source), name);
	// Waiters in one process queue here, so only one of them polls the file
	// lock. Each poll reads every claim synchronously; 38 polling waiters in
	// one dispatcher starved its event loop, and the holder's finished git
	// stayed unreaped for minutes, stretching lock waits past 50 minutes.
	const previous = inProcessGitDirLocks.get(lockDir) ?? Promise.resolve();
	let finished!: () => void;
	const tail = previous.then(
		() =>
			new Promise<void>((resolve) => {
				finished = resolve;
			}),
	);
	inProcessGitDirLocks.set(lockDir, tail);
	await previous;
	let lock: ReturnType<typeof beginFileLock> | undefined;
	let blocker: LockHolder | undefined;
	let queuedAhead: number | undefined;
	const holderPath = join(lockDir, LOCK_HOLDER_FILE);
	let record: string | undefined;
	let acquired: number | undefined;
	try {
		lock = beginFileLock(lockDir);
		while (!lock.ready()) {
			const holder = readLockHolder(lockDir);
			// A record left by a crashed holder names nobody.
			if (
				holder &&
				(!blocker || holder.startedAt < blocker.startedAt) &&
				processAlive(holder.pid)
			)
				blocker = holder;
			// With no holder record, the turn belongs to a process whose event
			// loop has not yet noticed it; name that process instead.
			else if (!holder) queuedAhead ??= lock.blockingPids()[0];
			await sleep(50);
		}
		acquired = Date.now();
		record = JSON.stringify({
			pid: process.pid,
			operation: operationName,
			startedAt: new Date().toISOString(),
		} satisfies LockHolder);
		writeFileSync(holderPath, `${record}\n`, { mode: 0o600 });
		waited?.(
			acquired - started,
			blocker
				? describeLockHolder(blocker)
				: queuedAhead !== undefined
					? `pid ${queuedAhead}, queued ahead`
					: undefined,
		);
		return await operation();
	} finally {
		// The hold includes any time this process's event loop was busy
		// elsewhere before it could release: that delay blocks every waiter.
		const heldMs = acquired === undefined ? 0 : Date.now() - acquired;
		if (heldMs >= LONG_LOCK_HOLD_MS)
			console.error(
				`${new Date().toISOString()} tedix: pid ${process.pid} held ${name} for ${(heldMs / 1000).toFixed(1)} s (${operationName}) in ${source}`,
			);
		try {
			if (record && readFileSync(holderPath, "utf8").trim() === record)
				rmSync(holderPath, { force: true });
		} catch {
			// A missing holder record needs no cleanup.
		}
		lock?.release();
		finished();
		if (inProcessGitDirLocks.get(lockDir) === tail)
			inProcessGitDirLocks.delete(lockDir);
	}
}

// Git creates a metadata directory before writing its initialization lock.
// Coordinate add and prune across dispatcher processes sharing one repository.
function withLaneWorktreeLock<T>(
	source: string,
	operationName: string,
	operation: () => Promise<T>,
	waited?: LockWaited,
): Promise<T> {
	return withGitDirLock(
		source,
		"tedix-worktree-lock",
		operationName,
		operation,
		waited,
	);
}

// Refreshing the shared checkout rewrites its index under index.lock; an
// admission racing that merge failed on "File exists" and deferred ready
// Work. Serialize fetch and merge across dispatcher processes so a peer
// waits its turn; a real Git error or someone else's index.lock still fails.
function withLaneSourceLock<T>(
	source: string,
	operationName: string,
	operation: () => Promise<T>,
	waited?: LockWaited,
): Promise<T> {
	return withGitDirLock(
		source,
		"tedix-source-lock",
		operationName,
		operation,
		waited,
	);
}

/**
 * Fetch and merge start Git's automatic gc and maintenance in the foreground,
 * and a repack of the shared source held the source lock for over 30 minutes
 * while every run setup waited. Commands under the source lock never start
 * it; `startSourceMaintenance` runs it after the lock is released.
 */
const NO_AUTO_MAINTENANCE = ["-c", "gc.auto=0", "-c", "maintenance.auto=false"];
const SOURCE_LOCK_GIT_TIMEOUT_MS = 60_000;

/**
 * Runs one Git command under the source lock. On timeout the whole process
 * group is killed: killing only `git` leaves a child holding its output
 * pipes, and the command would not return until that child exits.
 */
function sourceLockGit(repo: string, args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn("git", ["-C", repo, ...NO_AUTO_MAINTENANCE, ...args], {
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				if (child.pid) process.kill(-child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		}, SOURCE_LOCK_GIT_TIMEOUT_MS);
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (timedOut)
				reject(
					new Error(
						`git ${args[0]} timed out after ${SOURCE_LOCK_GIT_TIMEOUT_MS / 1000} s under the source lock`,
					),
				);
			else if (code !== 0)
				reject(
					new Error(`Command failed: git ${args.join(" ")}\n${stderr.trim()}`),
				);
			else resolve(stdout.trim());
		});
	});
}

const SOURCE_MAINTENANCE_INTERVAL_MS = 60 * 60_000;
const SOURCE_MAINTENANCE_STAMP = "tedix-maintenance-started";

/**
 * Starts `git maintenance run --auto` in the background at most hourly per
 * repository. It holds no Tedix lock and nobody waits for it.
 */
async function startSourceMaintenance(repo: string): Promise<void> {
	try {
		const stamp = join(await gitCommonDir(repo), SOURCE_MAINTENANCE_STAMP);
		try {
			const age = Date.now() - statSync(stamp).mtimeMs;
			if (age >= 0 && age < SOURCE_MAINTENANCE_INTERVAL_MS) return;
		} catch {
			// No stamp yet: maintenance has not been started here.
		}
		writeFileSync(stamp, `${new Date().toISOString()}\n`);
		spawn("git", ["-C", repo, "maintenance", "run", "--auto", "--quiet"], {
			detached: true,
			stdio: "ignore",
			env: detachedGitEnv(),
		}).unref();
	} catch {
		// Skipped maintenance is retried after a later fetch.
	}
}

// Run checkouts share refs/remotes/origin/main with the dispatcher's source
// repository, so two fetches racing on that ref fail with "cannot lock ref ...
// is at X but expected Y" and used to fail Work preparation. Take the shared
// source lock and retry the lock-ref error once more before giving up.
export async function fetchOriginMain(
	repo: string,
	flags: string[] = [],
): Promise<void> {
	const args = [
		"fetch",
		...flags,
		"origin",
		"refs/heads/main:refs/remotes/origin/main",
	];
	for (let attempt = 0; ; attempt++) {
		try {
			await withLaneSourceLock(repo, "fetch origin/main", () =>
				sourceLockGit(repo, args),
			);
			void startSourceMaintenance(repo);
			return;
		} catch (error) {
			if (attempt >= 3 || !/cannot lock ref/i.test(String(error))) throw error;
			await sleep(200 * 2 ** attempt);
		}
	}
}

/**
 * Adds the checkout without blocking the runner: a whole-repository checkout
 * can take minutes. Git names metadata after the checkout basename, so use a
 * UUID before moving to the run path: a removed registration can never alias
 * another run. Keep the registration locked throughout checkout and move.
 * Only registration and move hold the shared worktree lock; the locked
 * registration keeps `worktree prune` away while its files are written.
 */
async function addLaneWorktree(
	source: string,
	destination: string,
	head: string,
	timeoutMs: number,
	waited?: LockWaited,
) {
	if (!isCommitObjectId(head))
		throw new Error(
			`Refusing to add a worktree: ${LANE_MAIN_REF} did not resolve to a commit`,
		);
	// Someone may still remove the registration of a half-made checkout, for
	// example a cleanup in another process. Git then reports "is not a working
	// tree" at the move; nothing of ours is left, so prepare a fresh one.
	for (let attempt = 1; ; attempt++) {
		try {
			return await addLaneWorktreeOnce(
				source,
				destination,
				head,
				timeoutMs,
				waited,
			);
		} catch (error) {
			if (attempt >= 3 || !/is not a working tree/.test(String(error)))
				throw error;
			await withLaneWorktreeLock(
				source,
				"worktree prune",
				() => pruneLaneWorktrees(source),
				waited,
			);
		}
	}
}

async function addLaneWorktreeOnce(
	source: string,
	destination: string,
	head: string,
	timeoutMs: number,
	waited?: LockWaited,
) {
	const staging = join(dirname(destination), `lane-${randomUUID()}`);
	let moved = false;
	try {
		await withLaneWorktreeLock(
			source,
			"worktree add",
			() =>
				gitOutput(source, [
					"worktree",
					"add",
					"--quiet",
					"--no-checkout",
					"--detach",
					"--lock",
					"--reason",
					`${LANE_STAGING_LOCK_PREFIX}${process.pid}`,
					staging,
					head,
				]),
			waited,
		);
		await promisify(execFile)(
			"git",
			["-C", staging, "reset", "--hard", "--quiet"],
			{ encoding: "utf8", timeout: timeoutMs },
		);
		await withLaneWorktreeLock(
			source,
			"worktree move",
			async () => {
				await gitOutput(source, [
					"worktree",
					"move",
					"--force",
					"--force",
					staging,
					destination,
				]);
				moved = true;
				// From here the dispatcher's ordinary lock protects the checkout.
				await gitOutput(source, ["worktree", "unlock", destination]);
				await gitOutput(source, lockLaneWorktreeArgs(destination));
			},
			waited,
		);
	} catch (error) {
		const failure = error as { killed?: boolean; stderr?: string };
		const leftover = moved ? destination : staging;
		await gitOutput(source, [
			"worktree",
			"remove",
			"--force",
			"--force",
			leftover,
		]).catch(() => {});
		await rm(leftover, { recursive: true, force: true });
		throw new Error(
			`git worktree add failed: ${
				failure.killed
					? `timed out after ${Math.round(timeoutMs / 1000)} s`
					: failure.stderr?.trim() || String(error)
			}`,
		);
	}
}

/**
 * A fetch of origin/main this recent is reused instead of queuing another.
 * After a restart each dispatcher prepares dozens of runs at once; one fetch
 * and merge per preparation behind the shared source lock left 78 waiters
 * and about one admission every few minutes. Preparations within this
 * window share one fetch, as worktrees of one mirror usually do.
 */
const SOURCE_REFRESH_REUSE_MS = 45_000;
/**
 * A refresh that fails reuses origin/main fetched this recently. On 14 Dec
 * 2026 one Mac runner (18 cores, load average near 125, 17 GB swapped) had
 * fetches that normally finish in under 1 s run past the 60 s limit; each
 * timeout failed every preparation waiting on it, 11 at once. The checkout
 * still rebases onto the newest origin/main before it lands.
 */
const SOURCE_REFRESH_FALLBACK_MS = 15 * 60_000;
const SOURCE_REFRESH_STAMP = "tedix-source-refreshed";
const sourceRefreshes = new Map<string, Promise<LaneMainRefresh>>();

interface LaneMainRefresh {
	head: string;
	fetched: boolean;
	sourceWaitMs: number;
	/** The longest holder of the source lock while this refresh waited. */
	sourceHolder?: string;
	/** How long the fetch itself ran under the source lock. */
	fetchMs?: number;
	/** Why the fetch failed when an earlier origin/main was reused instead. */
	fallback?: { error: string; ageMs: number };
	/** Why the source checkout's own files were left behind origin/main. */
	sourceUpdateError?: string;
}

/** Reports how one checkout preparation waited on the shared Git locks. */
export type LaneCheckoutLog = (detail: string) => void;

async function fetchLaneMain(source: string): Promise<LaneMainRefresh> {
	const started = Date.now();
	// Preparations in this process join a refresh that is already running.
	let refresh = sourceRefreshes.get(source);
	const joined = !!refresh;
	if (!refresh) {
		refresh = refreshLaneMain(source).finally(() =>
			sourceRefreshes.delete(source),
		);
		sourceRefreshes.set(source, refresh);
	}
	const result = await refresh;
	return joined
		? {
				head: result.head,
				fetched: false,
				sourceWaitMs: Date.now() - started,
				sourceHolder: result.sourceHolder,
				fallback: result.fallback,
			}
		: result;
}

async function refreshLaneMain(source: string): Promise<LaneMainRefresh> {
	const stamp = join(await gitCommonDir(source), SOURCE_REFRESH_STAMP);
	const stampAge = () => {
		try {
			const age = Date.now() - statSync(stamp).mtimeMs;
			return age >= 0 ? age : undefined;
		} catch {
			return undefined;
		}
	};
	const recent = () => (stampAge() ?? Infinity) < SOURCE_REFRESH_REUSE_MS;
	const current = async () => {
		try {
			const head = await gitOutput(source, [
				"rev-parse",
				"--verify",
				`${LANE_MAIN_REF}^{commit}`,
			]);
			return isCommitObjectId(head) ? head : undefined;
		} catch {
			return undefined;
		}
	};
	// Another dispatcher fetched moments ago: use origin/main without queuing.
	if (recent()) {
		const head = await current();
		if (head) return { head, fetched: false, sourceWaitMs: 0 };
	}
	let sourceWaitMs = 0;
	let sourceHolder: string | undefined;
	const refresh = await withLaneSourceLock(
		source,
		"fetch and merge origin/main",
		async (): Promise<LaneMainRefresh> => {
			if (recent()) {
				const head = await current();
				if (head)
					return {
						head,
						fetched: false,
						sourceWaitMs,
						sourceHolder,
					};
			}
			const originMain = ["origin", "refs/heads/main:refs/remotes/origin/main"];
			const fetchStarted = Date.now();
			try {
				await sourceLockGit(source, ["fetch", ...originMain]);
			} catch (error) {
				if (
					!/^fatal: (?:pack has \d+ unresolved deltas?|unresolved deltas left after unpacking)$/m.test(
						String(error),
					)
				)
					throw error;
				// A full pack can restore a delta base that negotiation assumed we had.
				await sourceLockGit(source, [
					"fetch",
					"--refetch",
					"--no-auto-maintenance",
					"--no-prune",
					"--no-prune-tags",
					"--no-tags",
					...originMain,
				]);
			}
			const fetchMs = Date.now() - fetchStarted;
			const fetched = await current();
			if (!fetched)
				throw new Error(
					`Fetch completed but ${LANE_MAIN_REF} did not resolve to a commit`,
				);
			writeFileSync(stamp, `${fetched}\n`);
			// Checkouts start from origin/main, so moving the source's own
			// files forward is optional. On 14 Dec, 39 of 81 failed setups
			// were this status or merge timing out on an overloaded host after
			// the fetch had already succeeded.
			let sourceUpdateError: string | undefined;
			try {
				if (
					!(await sourceLockGit(source, ["status", "--porcelain"])) &&
					(await gitSucceeds(source, [
						"merge-base",
						"--is-ancestor",
						"HEAD",
						fetched,
					]))
				)
					await sourceLockGit(source, ["merge", "--ff-only", fetched]);
			} catch (error) {
				sourceUpdateError = String(error).split("\n")[0]!;
			}
			return {
				head: fetched,
				fetched: true,
				sourceWaitMs,
				sourceHolder,
				fetchMs,
				sourceUpdateError,
			};
		},
		(ms, holder) => {
			sourceWaitMs = ms;
			sourceHolder = holder;
		},
	).catch(async (error: unknown): Promise<LaneMainRefresh> => {
		const ageMs = stampAge();
		const head = await current();
		if (!head)
			throw new Error(
				`Unable to resolve ${LANE_MAIN_REF} to a commit after fetching origin/main: ${String(error).split("\n")[0]}`,
				{ cause: error },
			);
		if (ageMs === undefined || ageMs >= SOURCE_REFRESH_FALLBACK_MS) throw error;
		return {
			head,
			fetched: false,
			sourceWaitMs,
			sourceHolder,
			fallback: { error: String(error).split("\n")[0]!, ageMs },
		};
	});
	if (refresh.fetched) void startSourceMaintenance(source);
	return refresh;
}

function logLaneCheckout(
	log: LaneCheckoutLog | undefined,
	refresh: LaneMainRefresh,
	worktreeWait: { ms: number; holder?: string },
	started: number,
) {
	const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
	const origin = refresh.fallback
		? `origin/main from ${seconds(refresh.fallback.ageMs)} ago reused because the refresh failed (${refresh.fallback.error})`
		: refresh.fetched
			? `origin/main fetched in ${seconds(refresh.fetchMs ?? 0)}`
			: "origin/main reused";
	const sourceUpdate = refresh.sourceUpdateError
		? `; source checkout not moved forward (${refresh.sourceUpdateError})`
		: "";
	log?.(
		`${origin} after ${seconds(refresh.sourceWaitMs)} waiting for the source lock${refresh.sourceHolder ? ` (held by ${refresh.sourceHolder})` : ""}; ${seconds(worktreeWait.ms)} waiting for the worktree lock${worktreeWait.holder ? ` (held by ${worktreeWait.holder})` : ""}; ready in ${seconds(Date.now() - started)}${sourceUpdate}`,
	);
}

async function checkoutCleanLaneMain(
	repo: string,
	head: string,
): Promise<boolean> {
	if (
		(await gitOutput(repo, ["status", "--porcelain"])) ||
		(await laneCheckoutInterrupted(repo)) ||
		!(await gitSucceeds(repo, ["merge-base", "--is-ancestor", "HEAD", head]))
	)
		return false;
	await gitOutput(repo, [
		"checkout",
		"--detach",
		"--no-overwrite-ignore",
		head,
	]);
	return true;
}

/** Refresh a retry's base when doing so leaves all unfinished work intact. */
export async function refreshRetainedLaneWorktree(
	source: string,
	repo: string,
	log?: LaneCheckoutLog,
) {
	const started = Date.now();
	const refresh = await fetchLaneMain(source);
	logLaneCheckout(log, refresh, { ms: 0 }, started);
	const { head } = refresh;
	return (await checkoutCleanLaneMain(repo, head)) ? head : undefined;
}

/**
 * Provisions the checkout for one dispatch of a Work revision and returns its
 * path. The caller only passes a path inside this dispatcher's own `runs/`
 * directory and has already excluded a live lane process for that receipt.
 *
 * A worktree still registered there was left by an earlier dispatch of the
 * same revision that failed before any model turn. It is reused when it is
 * clean and holds no commit origin/main lacks; otherwise it stays untouched for
 * inspection and the retry gets the next free sibling path.
 */
export async function provisionLaneWorktree(
	source: string,
	destination: string,
	log?: LaneCheckoutLog,
	addTimeoutMs = 5 * 60_000,
): Promise<string> {
	const started = Date.now();
	const refresh = await fetchLaneMain(source);
	const { head } = refresh;
	const worktreeWait: { ms: number; holder?: string } = { ms: 0 };
	let longestWaitMs = 0;
	const waited = (ms: number, holder?: string) => {
		worktreeWait.ms += ms;
		if (holder && ms >= longestWaitMs) {
			longestWaitMs = ms;
			worktreeWait.holder = holder;
		}
	};
	await withLaneWorktreeLock(
		source,
		"worktree prune",
		() => pruneLaneWorktrees(source),
		waited,
	);
	const registered = new Map(
		(await gitOutput(source, ["worktree", "list", "--porcelain", "-z"]))
			.split("\0\0")
			.filter((entry) => entry.startsWith("worktree "))
			.map((entry) => {
				const [path, ...attributes] = entry.split("\0");
				const lock = attributes.find(
					(line) => line === "locked" || line.startsWith("locked "),
				);
				return [canonicalPath(path!.slice("worktree ".length)), lock];
			}),
	);
	const isRegistered = (path: string) => registered.has(canonicalPath(path));
	if (isRegistered(destination)) {
		const lock = registered.get(canonicalPath(destination));
		// A missing checkout or one locked by someone else is left in place.
		if (
			(lock === undefined || lock === `locked ${LANE_WORKTREE_LOCK_REASON}`) &&
			existsSync(destination) &&
			(await checkoutCleanLaneMain(destination, head))
		) {
			if (lock === undefined)
				await gitOutput(source, lockLaneWorktreeArgs(destination));
			logLaneCheckout(log, refresh, worktreeWait, started);
			return destination;
		}
	}
	// A prior run may have used a different source. Leave its Git
	// registration and working files where they are.
	if (isRegistered(destination) || existsSync(join(destination, ".git"))) {
		let next = 2;
		while (
			isRegistered(`${destination}-${next}`) ||
			existsSync(`${destination}-${next}`)
		)
			next++;
		destination = `${destination}-${next}`;
	}
	if (existsSync(destination)) {
		// Files Git does not know may be unfinished work. Preserve them outside
		// the retry path.
		const recovery = mkdtempSync(`${destination}.orphan-`);
		renameSync(destination, join(recovery, "repo"));
	}
	await addLaneWorktree(source, destination, head, addTimeoutMs, waited);
	logLaneCheckout(log, refresh, worktreeWait, started);
	return destination;
}
