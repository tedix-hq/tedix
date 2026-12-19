import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { gitOutput, gitSucceeds } from "./lane-git";

/**
 * Lane workers follow the repository's worktree-closeout guide, which removes
 * a landed checkout. The dispatcher still needs it to collect proof, so it
 * holds a Git lock that plain `git worktree remove` refuses until
 * `cleanupLaneWorktree` releases it.
 */
export const LANE_WORKTREE_LOCK_REASON =
	"Tedix dispatcher checkout: removed by the dispatcher after it collects proof";

/**
 * While a checkout is being provisioned its UUID-named folder is locked with
 * the owning process id. Between `worktree add` and `worktree move` the folder
 * is a clean tree no process uses, and cleanup used to remove its registration
 * there, so the move failed with "is not a working tree".
 */
export const LANE_STAGING_LOCK_PREFIX =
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
export function dispatcherLock(lock: string | undefined): boolean {
	if (lock === `locked ${LANE_WORKTREE_LOCK_REASON}`) return true;
	const owner = stagingLockOwner(lock);
	return owner !== undefined && !processRunning(owner);
}

/** A checkout some live process is still provisioning. */
export function beingPrepared(lock: string | undefined): boolean {
	const owner = stagingLockOwner(lock);
	return owner !== undefined && processRunning(owner);
}

/**
 * A lane worker that deletes its checkout folder leaves a registration the
 * run sweep never revisits, and the dispatcher's lock keeps `worktree prune`
 * from dropping it. Release our lock on every registration whose folder is
 * gone, then prune. Call it inside `withLaneWorktreeLock`.
 */
export async function pruneLaneWorktrees(source: string): Promise<void> {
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
	// Git's default grace period leaves recently broken pointers registered.
	// Live staging checkouts and foreign locks remain protected by Git.
	await gitOutput(source, ["worktree", "prune", "--expire=now"]);
}

export function lockLaneWorktreeArgs(destination: string): string[] {
	return [
		"worktree",
		"lock",
		"--reason",
		LANE_WORKTREE_LOCK_REASON,
		destination,
	];
}

/**
 * Git registers the canonical path, so a folder that is gone is compared
 * through its parent's realpath to match the recorded entry.
 */
export function canonicalPath(path: string): string {
	if (existsSync(path)) return realpathSync(path);
	const parent = dirname(path);
	return existsSync(parent)
		? join(realpathSync(parent), basename(path))
		: resolve(path);
}
