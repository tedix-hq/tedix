import { heavyCommand } from "./utility-clamp";
import { spawn } from "node:child_process";
import { rmSync, statSync, writeFileSync } from "node:fs";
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
	gitCommitExists,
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
const ORIGIN_MAIN_REFSPEC = `refs/heads/main:${LANE_MAIN_REF}`;

/**
 * Runs a bounded Git command. On timeout the whole process
 * group is killed: killing only `git` leaves a child holding its output
 * pipes, and the command would not return until that child exits.
 */
function sourceGit(repo: string, args: string[]): Promise<string> {
	const readsRemote = args[0] === "ls-remote";
	const step = readsRemote
		? "git ls-remote origin/main"
		: `git ${args[0]} under the source lock`;
	const limit = publishTimeLeft(
		step,
		readsRemote ? 10_000 : SOURCE_LOCK_GIT_TIMEOUT_MS,
	);
	const started = performance.now();
	const fetchConfig = args[0] === "fetch" ? MAIN_FETCH_CONFIG : [];
	const gitArgs = ["-C", repo, ...NO_AUTO_MAINTENANCE, ...fetchConfig, ...args];
	const [command, commandArgs] = readsRemote
		? ["git", gitArgs]
		: heavyCommand("git", gitArgs);
	return new Promise((resolve, reject) => {
		const child = spawn(command, commandArgs, {
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...detachedGitEnv(), GIT_TERMINAL_PROMPT: "0" },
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

/** A fresh remote observation, pinned to an immutable commit for local proof. */
export async function proofMainHead(repo: string): Promise<string> {
	const advertised = await sourceGit(repo, [
		"ls-remote",
		"--exit-code",
		"--refs",
		"origin",
		"refs/heads/main",
	]);
	const head = advertised.split("\t")[0];
	if (
		!head ||
		!isCommitObjectId(head) ||
		advertised !== `${head}\trefs/heads/main`
	)
		throw new Error("Git did not advertise a single origin/main commit");
	if (await gitCommitExists(repo, head)) return head;

	await fetchOriginMain(repo, ["--no-tags"], head);
	if (!(await gitCommitExists(repo, head)))
		throw new Error(
			`Advertised origin/main ${head} is still missing after the fetch`,
		);
	return head;
}

const SOURCE_MAINTENANCE_INTERVAL_MS = 60 * 60_000;
const SOURCE_MAINTENANCE_STAMP = "tedix-maintenance-started";
/** Far longer than one maintenance run takes. */
const ABANDONED_MAINTENANCE_LOCK_MS = 24 * 60 * 60_000;

/**
 * Starts compaction and commit-graph maintenance at most hourly per
 * repository. Git serializes the tasks with its maintenance lock.
 * These tasks preserve refs and objects and do not hold a Tedix lock.
 */
async function startSourceMaintenance(repo: string): Promise<void> {
	try {
		const common = await gitCommonDir(repo);
		const stamp = join(common, SOURCE_MAINTENANCE_STAMP);
		try {
			const age = Date.now() - statSync(stamp).mtimeMs;
			if (age >= 0 && age < SOURCE_MAINTENANCE_INTERVAL_MS) return;
		} catch {
			// No stamp yet: maintenance has not been started here.
		}
		writeFileSync(stamp, `${new Date().toISOString()}\n`);
		// A killed run leaves its lock behind, and Git then skips every later
		// run without an error while loose refs and objects slow each fetch.
		const lock = join(common, "objects", "maintenance.lock");
		const held = statSync(lock, { throwIfNoEntry: false });
		if (held && Date.now() - held.mtimeMs > ABANDONED_MAINTENANCE_LOCK_MS)
			rmSync(lock, { force: true });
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

// Unpinned refreshes only share queued reads. An already advertised proof tip
// can also share an in-progress fetch for the same SHA.
const queuedProofFetches = new Map<string, Promise<void>>();

// Run checkouts share refs/remotes/origin/main with the dispatcher's source
// repository, so two fetches racing on that ref fail with "cannot lock ref ...
// is at X but expected Y" and used to fail Work preparation. Take the shared
// source lock and retry the lock-ref error once more before giving up.
export async function fetchOriginMain(
	repo: string,
	flags: string[] = [],
	requiredHead?: string,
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
		requiredHead,
		/^(?:\/|[^/:]+:)/.test(origin) ? null : repo,
	]);
	return queueProofFetch(key, (started) =>
		fetchProofBatch(repo, flags, started, requiredHead),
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
	requiredHead: string | undefined,
) {
	const args = ["fetch", ...flags, "origin", ORIGIN_MAIN_REFSPEC];
	for (let attempt = 0; ; attempt++) {
		try {
			const fetched = await withLaneSourceLock(
				repo,
				"fetch origin/main",
				async () => {
					// A checkout refresh or another process may have fetched the tip.
					if (requiredHead && (await gitCommitExists(repo, requiredHead)))
						return false;
					if (!requiredHead) started();
					await sourceGit(repo, args);
					return true;
				},
			);
			if (fetched) void startSourceMaintenance(repo);
			return;
		} catch (error) {
			if (
				requiredHead ||
				attempt >= 3 ||
				!/cannot lock ref/i.test(String(error))
			)
				throw error;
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
			const originMain = ["origin", ORIGIN_MAIN_REFSPEC];
			const fetchStarted = Date.now();
			try {
				await sourceGit(source, ["fetch", ...originMain]);
			} catch (error) {
				if (
					!/^fatal: (?:pack has \d+ unresolved deltas?|unresolved deltas left after unpacking)$/m.test(
						String(error),
					)
				)
					throw error;
				// A full pack can restore a delta base that negotiation assumed we had.
				await sourceGit(source, [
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
					!(await sourceGit(source, ["status", "--porcelain"])) &&
					(await gitSucceeds(source, [
						"merge-base",
						"--is-ancestor",
						"HEAD",
						fetched,
					]))
				)
					await sourceGit(source, ["merge", "--ff-only", fetched]);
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
