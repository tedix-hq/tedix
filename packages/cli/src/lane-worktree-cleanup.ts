import { existsSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runGit } from "./lane-git";
import {
	checkoutSettlementTimedOut,
	checkoutSuperseded,
	runFolderSettled,
} from "./lane-run-guard";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import { runDependencySeedJob } from "./lane-dependency-seed-job";
import { tedixConfigDir } from "./lane-retention-config";
import { withLaneWorktreeLock } from "./lane-git-locks";
import { laneWorktreeInUse } from "./lane-processes";
import { stopRunFolderProcesses } from "./lane-run-processes";
import { saveCheckoutWork } from "./lane-saved-work";
import {
	saveLostCheckout,
	saveRegisteredCheckout,
} from "./lane-worktree-eviction";
import { lostGitDir, staleFolder } from "./lane-worktree-folder";
import {
	beingPrepared,
	dispatcherLock,
	canonicalPath,
	lockLaneWorktreeArgs,
} from "./lane-worktree-registration";

/**
 * Removes a lane worktree when nothing in it is still the only copy of the
 * work: every change is already a deletion or ignored build output, HEAD has
 * no commit missing from `origin/main`, and no live process uses it.
 *
 * With `evict`, a checkout untouched for an hour that still holds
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
 * `"superseded"` saves and releases an earlier checkout no receipt still names.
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
		| "superseded"
		| "unconfirmed" = false,
	refused: (reason: string) => void = () => {},
	preserve?: () => Promise<unknown>,
	stopped?: (summary: string) => void,
	endedTime?: Parameters<typeof runFolderSettled>[2],
	cleanOnly = false,
	preview?: (action: "remove" | "save and remove") => void,
): Promise<boolean> {
	let failure = "";
	const terminal = evict === "terminal" || evict === "completed";
	const superseded = evict === "superseded";
	const canRemove = () => {
		if (superseded) {
			if (checkoutSuperseded(destination)) return true;
			refused(
				"no replacement checkout or an active receipt still refers to this checkout",
			);
			return false;
		}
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
	if (
		!preview &&
		!superseded &&
		evict !== "unconfirmed" &&
		inUse === laneWorktreeInUse
	) {
		const leaked = await stopRunFolderProcesses(destination);
		if (leaked.length)
			stopped?.(
				`stopped ${leaked.length} process(es) left in ${destination}: ${leaked
					.map(({ pid, command }) => `${pid} ${command}`)
					.join("; ")}`,
			);
	}
	const run = async (repo: string, args: string[], timeout = 10_000) => {
		try {
			return {
				stdout: await runGit(["-C", repo, ...args], {
					timeout,
					...(preview
						? { env: { ...detachedGitEnv(), GIT_OPTIONAL_LOCKS: "0" } }
						: {}),
				}),
			};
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
	const stillInUse = () =>
		superseded && inUse === laneWorktreeInUse
			? laneWorktreeInUse(destination, "checkout")
			: inUse(destination);
	if (!existsSync(destination)) {
		if (preview) return false;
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
			superseded ||
			preview ||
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
	// With a replacement checkout we cannot distinguish intentional deletions
	// from an old interrupted cleanup, so preserve deletion-only edits too.
	const emptied = superseded
		? changes.length === 0
		: changes.every((line) => /^(?: D|D )/.test(line));
	// A terminal Attempt cannot resume; preserve its work without an age delay.
	const evictable =
		evict && (superseded || terminal || staleFolder(destination));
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
	if (preview) {
		preview(holdsWork ? "save and remove" : "remove");
		return true;
	}
	if (holdsWork) {
		try {
			await preserve?.();
		} catch (error) {
			refused(`creating a restore point failed: ${(error as Error).message}`);
			return false;
		}
		if (superseded) {
			try {
				await saveCheckoutWork(destination);
			} catch (error) {
				refused(
					`saving the work as a Git ref failed: ${(error as Error).message}`,
				);
				return false;
			}
		} else {
			const saveFailure = await saveRegisteredCheckout(
				source,
				destination,
				!emptied,
				run,
			);
			if (saveFailure) {
				refused(saveFailure);
				return false;
			}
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
			if (!superseded)
				await runDependencySeedJob(
					"recycle",
					destination,
					tedixConfigDir(process.env),
				);
		} catch {}
		if ((cleanOnly || superseded) && (!canRemove() || (await stillInUse()))) {
			if (lock !== undefined)
				await run(source, lockLaneWorktreeArgs(destination));
			if (superseded) refused("checkout protection changed during cleanup");
			return false;
		}
		// Deleting a checkout file by file takes minutes, and a runner restart in
		// that time left a half-deleted checkout that Git could no longer read.
		// One rename takes it out of the checkout path at once; a folder left by
		// an interrupted delete is a `repo.orphan-removed-*` the sweep removes.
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
