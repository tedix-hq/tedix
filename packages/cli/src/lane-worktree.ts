import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	gitOutput,
	gitSucceeds,
	laneCheckoutInterrupted,
	LANE_MAIN_REF,
	isCommitObjectId,
} from "./lane-git";
import { type LockWaited, withLaneWorktreeLock } from "./lane-git-locks";
import { type LaneMainRefresh, fetchLaneMain } from "./lane-source-refresh";
import {
	LANE_WORKTREE_LOCK_REASON,
	LANE_STAGING_LOCK_PREFIX,
	canonicalPath,
	lockLaneWorktreeArgs,
	pruneLaneWorktrees,
} from "./lane-worktree-registration";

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

/** Reports how one checkout preparation waited on the shared Git locks. */
export type LaneCheckoutLog = (detail: string) => void;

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
