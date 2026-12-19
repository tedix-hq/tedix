import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	statSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import { checkoutSettlementTimedOut, runFolderSettled } from "./lane-run-guard";
import { runDependencySeedJob } from "./lane-dependency-seed-job";
import { tedixConfigDir } from "./lane-retention-config";
import { gitOutput, gitSucceeds } from "./lane-git";
import { withLaneWorktreeLock } from "./lane-git-locks";
import { laneWorktreeInUse } from "./lane-processes";
import { stopRunFolderProcesses } from "./lane-run-processes";
import {
	beingPrepared,
	dispatcherLock,
	canonicalPath,
	lockLaneWorktreeArgs,
} from "./lane-worktree-registration";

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
 * `"completed"` skips both waits after Work completion and landing are proven.
 * `"unconfirmed"` releases an old checkout without assuming its run settled.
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
	evict:
		| boolean
		| "terminal"
		| "pressure"
		| "completed"
		| "unconfirmed" = false,
	refused: (reason: string) => void = () => {},
	preserve?: () => Promise<unknown>,
	stopped?: (summary: string) => void,
	endedTime?: Parameters<typeof runFolderSettled>[2],
	cleanOnly = false,
): Promise<boolean> {
	let failure = "";
	const terminal = evict === "terminal" || evict === "completed";
	const canRemove = () => {
		if (
			evict === "unconfirmed"
				? checkoutSettlementTimedOut(destination)
				: runFolderSettled(
						dirname(destination),
						evict === "pressure" || evict === "completed",
						endedTime,
					)
		)
			return true;
		refused("run settlement is not confirmed");
		return false;
	};
	if (!canRemove()) return false;
	// Dev servers and watchers an ended run left behind keep its folder "in use".
	if (evict !== "unconfirmed" && inUse === laneWorktreeInUse) {
		const leaked = await stopRunFolderProcesses(dirname(destination));
		if (leaked.length)
			stopped?.(
				`stopped ${leaked.length} process(es) left in ${dirname(destination)}: ${leaked
					.map(({ pid, command }) => `${pid} ${command}`)
					.join("; ")}`,
			);
	}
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
				? `git ${args[0]} timed out after ${timeout / 1_000} s`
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
	const stillInUse = () => inUse(destination);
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
	if (
		cleanOnly &&
		(!status ||
			status.stdout.split("\0").some((line) => line && !line.startsWith("!! ")))
	) {
		refused("holds uncommitted files or Git status failed");
		return false;
	}
	if (!status || !head) {
		if (
			!evict ||
			(!terminal && !staleFolder(destination)) ||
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
	const evictable = evict && (terminal || staleFolder(destination));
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
		if (cleanOnly && (!canRemove() || (await stillInUse()))) {
			if (lock !== undefined)
				await run(source, lockLaneWorktreeArgs(destination));
			return false;
		}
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
