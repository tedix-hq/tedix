import { heavyCommand } from "./utility-clamp";
import { spawn } from "node:child_process";
import { statSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { MAIN_FETCH_CONFIG } from "../../../scripts/dev/push-fetch";
import { PublishTimeout } from "../../../scripts/dev/push-timeout";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import {
	gitCommonDir,
	gitOutput,
	gitSucceeds,
	publishTimeLeft,
	LANE_MAIN_REF,
	isCommitObjectId,
} from "./lane-git";
import { withLaneSourceLock } from "./lane-git-locks";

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
	const step = `git ${args[0]} under the source lock`;
	const limit = publishTimeLeft(step, SOURCE_LOCK_GIT_TIMEOUT_MS);
	const started = performance.now();
	const fetchConfig = args[0] === "fetch" ? MAIN_FETCH_CONFIG : [];
	return new Promise((resolve, reject) => {
		const child = spawn(
			...heavyCommand("git", [
				"-C",
				repo,
				...NO_AUTO_MAINTENANCE,
				...fetchConfig,
				...args,
			]),
			{
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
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
		}, limit);
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (timedOut)
				reject(new PublishTimeout(step, performance.now() - started, limit));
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
 * Starts compaction and commit-graph maintenance at most hourly per
 * repository. Git serializes the tasks with its maintenance lock.
 * These tasks preserve refs and objects and do not hold a Tedix lock.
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
		const child = spawn(
			...heavyCommand("git", [
				"-C",
				repo,
				"maintenance",
				"run",
				"--quiet",
				"--task=pack-refs",
				"--task=commit-graph",
				"--task=loose-objects",
			]),
			{ detached: true, stdio: "ignore", env: detachedGitEnv() },
		);
		child.on("error", () => {
			// A later fetch can start the next hourly run.
		});
		child.unref();
	} catch {
		// Skipped maintenance is retried after a later fetch.
	}
}

// Share only queued reads. Once Git starts, a later proof may refer to a
// commit pushed after that fetch sampled origin, so it needs a new batch.
const queuedProofFetches = new Map<string, Promise<void>>();

// Run checkouts share refs/remotes/origin/main with the dispatcher's source
// repository, so two fetches racing on that ref fail with "cannot lock ref ...
// is at X but expected Y" and used to fail Work preparation. Take the shared
// source lock and retry the lock-ref error once more before giving up.
export async function fetchOriginMain(
	repo: string,
	flags: string[] = [],
): Promise<void> {
	const [common, origin] = await Promise.all([
		gitCommonDir(repo),
		gitOutput(repo, ["remote", "get-url", "origin"]),
	]);
	// A relative local origin resolves separately in each worktree.
	const key = JSON.stringify([
		common,
		origin,
		flags,
		/^(?:\/|[^/:]+:)/.test(origin) ? null : repo,
	]);
	return queueProofFetch(key, (started) =>
		fetchProofBatch(repo, flags, started),
	);
}

export function queueProofFetch(
	key: string,
	fetch: (started: () => void) => Promise<void>,
) {
	const queued = queuedProofFetches.get(key);
	if (queued) return queued;
	let started = false;
	const forget = () => {
		if (queuedProofFetches.get(key) === pending) queuedProofFetches.delete(key);
	};
	const pending = fetch(() => {
		if (started) return;
		started = true;
		queuedProofFetches.delete(key);
	}).finally(forget);
	if (!started) queuedProofFetches.set(key, pending);
	return pending;
}

async function fetchProofBatch(
	repo: string,
	flags: string[],
	started: () => void,
) {
	const args = [
		"fetch",
		...flags,
		"origin",
		"refs/heads/main:refs/remotes/origin/main",
	];
	for (let attempt = 0; ; attempt++) {
		try {
			await withLaneSourceLock(repo, "fetch origin/main", () => {
				started();
				return sourceLockGit(repo, args);
			});
			void startSourceMaintenance(repo);
			return;
		} catch (error) {
			if (attempt >= 3 || !/cannot lock ref/i.test(String(error))) throw error;
			await sleep(200 * 2 ** attempt);
		}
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

export interface LaneMainRefresh {
	head: string;
	fetched: boolean;
	/** This caller waited for a refresh that was already in progress. */
	joined?: true;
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

export async function fetchLaneMain(source: string): Promise<LaneMainRefresh> {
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
				...result,
				fetched: false,
				joined: true,
				sourceWaitMs: Date.now() - started,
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
