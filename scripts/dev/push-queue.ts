#!/usr/bin/env bun

/**
 * Pushes HEAD to main one session at a time on this machine.
 *
 * Parallel sessions used to run the pre-push gates side by side and then lose
 * the race to main, wasting a full gate run each time. This takes a lock in the
 * repository's common git dir (shared by every worktree), and only while
 * holding it fetches, rebases onto origin/main and runs a plain
 * `git push origin <rebased-sha>:main`, so the pre-push hook runs every gate as usual.
 * If the push still loses to a push made from another machine, it rebases and
 * retries up to twice. Waiting sessions block in arrival order. When multiple
 * compatible tickets wait, push-train.ts integrates up to MAX_TRAIN_LANES of
 * them (skipping, not stopping at, incompatible ones) in a temporary worktree
 * and pushes once through the same hook. Conflicting lanes are left out and
 * retried alone; a rejected candidate is split in halves and re-gated. A
 * single ticket keeps the original rebase/push path. Waiting sessions print
 * their place and an estimate from recent lock holds (push-queue-history.jsonl).
 *
 * Previous failures are diagnostic history, never a reason to skip new gates.
 * Every refusal ends with one sentence that says what stopped this push and
 * what to do next.
 *
 * Dead holders and tickets are removed. A living holder never expires: its
 * pre-push gates may still be running. No daemon.
 *
 * At most once a day, a successful push also starts `worktree:gc --apply` in
 * the background from the main checkout (log in
 * <git-common-dir>/worktree-gc.log), so finished worktrees and merged branches
 * are removed without anyone scheduling it. That command only removes merged,
 * clean, idle worktrees no process is using.
 *
 *   bun run push              # queue, rebase, gate, push
 *   bun run push --dry-run    # same, but `git push --dry-run` (gates still run)
 *   bun run push --detach     # return as soon as the worker queues the ticket
 *   bun run push --status ID  # check a ticket's result
 *   bun run push --status     # check whether this checkout's commit is on main
 */

import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	fstatSync,
	linkSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
	rmSync,
	statSync,
	writeSync,
	closeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { loadavg } from "node:os";
import { runCurrentQueue } from "./push-bootstrap";
import {
	authorizationAnswerMs,
	checkQueuedLane,
	laneRunEnded,
	serveLaneAuthorization,
} from "./push-authorization";
import { pushesToCanonicalRepo } from "../ci/push-range-selection.mjs";
import { fetchPushMain } from "./push-fetch";
import {
	CANDIDATE_TIMEOUT_MS,
	GIT_TIMEOUT_MS,
	PUSH_HOLD_MS,
	pushLoadBudget,
	runBounded,
	TIMED_OUT,
} from "./push-timeout";
import {
	atomicWrite,
	isAlive,
	pushTicketLog,
	pushTicketRefusal,
	pushTicketState,
	readPushTicket,
	validPushTicket,
	writePushTicket,
	type PushTicket,
} from "./push-ticket";
import {
	pushRejection,
	refusalSentence,
	type GateFailureKind,
	type GateVerdict,
} from "./push-gate-failure";
import { gateTimedOut, gateTimings } from "./push-gate-timing";
import {
	admitTrainLanes,
	finishLane,
	laneUnchanged,
	readLane,
	readResult,
	recoverTrainResults,
	resultFile,
	runTrain,
	snapshotLane,
} from "./push-train";
import type { CandidateTiming, Lane, TrainResult } from "./push-train-types";

const POLL_MS = 2000;
const REQUEUE_PAUSE_MS = 5000;
/** How often a waiting runner lane asks its own CLI whether its run ended. */
const RUN_CHECK_MS = 2 * 60_000;
const MAX_RETRIES = 2;
export const GC_EVERY_MS = 24 * 60 * 60 * 1000;

export type Holder = {
	pid: number;
	startedAt: number;
	train?: boolean;
	/** Ticket names in the running train, so waiters can tell they are in it. */
	lanes?: string[];
};

/** Lanes per candidate. A rejected candidate splits in halves, so a bad lane costs O(log n) gates. */
export const MAX_TRAIN_LANES = 12;
const HISTORY_KEEP = 200;
const HISTORY_WINDOW_MS = 48 * 60 * 60_000;

export type TrainRecord = {
	startedAt: number;
	finishedAt: number;
	lanes: number;
	dryRun?: boolean;
	candidates?: CandidateTiming[];
	/** Ordered splits of rejected candidates. The last group for a ticket wins. */
	retryGroups?: string[][];
};

export type RetryRecord = {
	key: string;
	gate: string;
	result: "failed" | "passed";
	at: number;
	/** Whose failure it was; a record without one predates kinds and counts as "change". */
	kind?: GateFailureKind;
	/** The gate's own reason, so a refusal stays explainable after its run folder is gone. */
	detail?: string;
};

/**
 * Waiting tickets that can join this train, oldest first, up to `max`.
 * Incompatible tickets (no lane snapshot, other dry-run mode, changed
 * checkout) are skipped rather than ending the train; they keep their place
 * and take the lock themselves next. Only runners that can each authorize
 * their own commit can share a train across sessions.
 */
export function selectTrain<T extends { lane: Lane | null }>(
	waiting: T[],
	dryRun: boolean,
	unchanged: (lane: Lane) => boolean,
	max = MAX_TRAIN_LANES,
): (T & { lane: Lane })[] {
	const train: (T & { lane: Lane })[] = [];
	for (const entry of waiting) {
		if (train.length >= max) break;
		const lane = entry.lane;
		if (!lane || lane.dryRun !== dryRun || !unchanged(lane)) continue;
		const first = train[0]?.lane;
		const independent =
			first?.branch === null &&
			lane.branch === null &&
			first.authSocket &&
			lane.authSocket;
		if (
			first &&
			(!lane.agentSession ||
				!first.agentSession ||
				(lane.agentSession !== first.agentSession && !independent))
		)
			continue;
		train.push({ ...entry, lane });
	}
	return train;
}

export function readHistory(file: string): TrainRecord[] {
	try {
		return readFileSync(file, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as TrainRecord)
			.filter(
				(record) =>
					Number.isFinite(record.startedAt) &&
					Number.isFinite(record.finishedAt) &&
					Number.isFinite(record.lanes),
			);
	} catch {
		return [];
	}
}

export function recordTrain(file: string, record: TrainRecord) {
	const history = readHistory(file);
	const kept = history.filter(
		(entry, index) =>
			index >= history.length - (HISTORY_KEEP - 1) ||
			entry.finishedAt >= record.finishedAt - HISTORY_WINDOW_MS,
	);
	writeFileSync(
		`${file}.tmp`,
		[...kept, record].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
	);
	renameSync(`${file}.tmp`, file);
}

/** Keep unfinished splits separate across lock holds, including across holders. */
export function resumeTrain(
	waiting: string[],
	history: TrainRecord[],
): string[] {
	const groups = new Map<string, string[]>();
	for (const { retryGroups } of history) {
		for (const group of retryGroups ?? []) {
			for (const ticket of group) groups.set(ticket, group);
		}
	}
	const first = groups.get(waiting[0] ?? "");
	return waiting.filter((ticket) => groups.get(ticket) === first);
}

export function readRetryHistory(file: string): RetryRecord[] {
	try {
		return readFileSync(file, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as RetryRecord)
			.filter(
				(record) =>
					typeof record.key === "string" &&
					typeof record.gate === "string" &&
					(record.result === "failed" || record.result === "passed") &&
					Number.isFinite(record.at),
			);
	} catch {
		return [];
	}
}

export function recordRetry(file: string, record: RetryRecord) {
	const kept = readRetryHistory(file).slice(-(HISTORY_KEEP - 1));
	writeFileSync(
		`${file}.tmp`,
		[...kept, record].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
	);
	renameSync(`${file}.tmp`, file);
}

/**
 * Records a rejected push against its key and returns the sentence to print.
 * A gate that main fails too is not this change's failure and leaves no record.
 */
export function chargeRejection(
	file: string,
	key: string,
	verdict: GateVerdict,
	now = Date.now(),
): string {
	if (verdict.kind !== "main")
		recordRetry(file, {
			key,
			gate: verdict.gate,
			result: "failed",
			at: now,
			kind: verdict.kind,
			...(verdict.detail ? { detail: verdict.detail } : {}),
		});
	return refusalSentence({ reason: "gate", verdict });
}

export function ticketKey(cwd: string): string {
	const workItem =
		process.env.TEDIX_WORK_ID?.trim() ||
		git(["log", "-1", "--format=%B"], false, cwd).out.match(
			/^Work-Item:\s*(\S+)/m,
		)?.[1] ||
		"unassigned";
	return `${resolve(cwd)}|${workItem}`;
}

const minutes = (ms: number) => `${Math.max(1, Math.round(ms / 60000))} min`;

/**
 * The line a waiting process prints: its place, the running train, and an
 * estimate from the median of recent lock holds (trains of up to
 * MAX_TRAIN_LANES lanes). No history means no estimate rather than a guess.
 */
export function waitNote({
	ticket,
	tickets,
	holder,
	history,
	now,
}: {
	ticket: string;
	tickets: string[];
	holder: Holder | null;
	history: TrainRecord[];
	now: number;
}): string {
	const inTrain = holder?.lanes?.includes(ticket) ?? false;
	const running = holder
		? holder.lanes?.length
			? `a train of ${holder.lanes.length} lanes has run for ${minutes(now - holder.startedAt)}`
			: `a push has run for ${minutes(now - holder.startedAt)}`
		: "the lock is free";
	if (inTrain) return `push: your lane is in the running train; ${running}.`;
	const ahead = tickets
		.slice(0, Math.max(tickets.indexOf(ticket), 0))
		.filter((name) => !holder?.lanes?.includes(name)).length;
	const durations = history
		.slice(-10)
		.map((record) => record.finishedAt - record.startedAt)
		.sort((a, b) => a - b);
	const place = `push: ${ahead} waiting ahead of you; ${running}`;
	if (!durations.length) return `${place}.`;
	const median = durations[Math.floor(durations.length / 2)]!;
	const remaining = holder ? Math.max(median - (now - holder.startedAt), 0) : 0;
	const start = remaining + Math.floor(ahead / MAX_TRAIN_LANES) * median;
	return `${place}. Estimated start in ~${minutes(start)}, done in ~${minutes(start + median)} (recent lock holds: ${minutes(median)} median).`;
}

export function isStale(
	holder: Holder | null,
	alive: (pid: number) => boolean = isAlive,
): boolean {
	if (
		!holder ||
		!Number.isFinite(holder.pid) ||
		!Number.isFinite(holder.startedAt)
	)
		return true;
	return !alive(holder.pid);
}

function readHolder(file: string): Holder | null {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as Holder;
	} catch {
		return null;
	}
}

/** Creates `file` atomically; on contention clears a stale holder once and retries. */
export function tryAcquire(
	file: string,
	now = Date.now(),
	alive: (pid: number) => boolean = isAlive,
): boolean {
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const fd = openSync(file, "wx");
			writeSync(
				fd,
				JSON.stringify({ pid: process.pid, startedAt: now } satisfies Holder),
			);
			closeSync(fd);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const holder = readHolder(file);
			// A holder still writing its JSON reads as null; give it a moment.
			const stat = statSync(file, { throwIfNoEntry: false });
			if (holder === null && stat && now - stat.mtimeMs < 5000) return false;
			if (holder !== null && !isStale(holder, alive)) return false;
			rmSync(file, { force: true });
		}
	}
	return false;
}

/** Queue tickets (`<arrivalMs>-<pid>`) of live processes, oldest first; dead ones are removed. */
export function liveTickets(
	dir: string,
	alive: (pid: number) => boolean = isAlive,
): string[] {
	const tickets: string[] = [];
	for (const name of readdirSync(dir)) {
		const pid = Number(name.split("-")[1]);
		if (Number.isInteger(pid) && alive(pid)) tickets.push(name);
		else rmSync(join(dir, name), { force: true });
	}
	return tickets.sort(
		(a, b) =>
			Number(a.split("-")[0]) - Number(b.split("-")[0]) || a.localeCompare(b),
	);
}

function git(args: string[], inherit = false, cwd = process.cwd()) {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: inherit ? "inherit" : "pipe",
		timeout: 5000,
		killSignal: "SIGKILL",
	});
	return {
		ok: result.status === 0,
		out: (result.stdout ?? "").trim(),
		err: (result.stderr ?? "").trim(),
	};
}

/**
 * False when the checkout and `origin/main` have no commit in common: main's
 * history was replaced after this checkout was made. Rebasing it would replay
 * the old history onto the new one and publish the replaced commits again.
 */
export function sharesHistoryWithMain(cwd = process.cwd()): boolean {
	return git(["merge-base", "HEAD", "origin/main"], false, cwd).ok;
}

function fetchAndRebase(
	deadline: number,
	expectedMain?: string,
): "ready" | "expired" | "failed" {
	if (Date.now() >= deadline) return "expired";
	const fetch = fetchPushMain(
		process.cwd(),
		process.env,
		Math.min(deadline, Date.now() + GIT_TIMEOUT_MS),
	);
	if (fetch.stderr) process.stderr.write(fetch.stderr);
	if (fetch.status === TIMED_OUT && Date.now() >= deadline) return "expired";
	if (fetch.status !== 0) {
		if (fetch.error) console.error(fetch.error.message);
		console.error(refusalSentence({ reason: "fetch" }));
		return "failed";
	}
	if (!sharesHistoryWithMain()) {
		console.error(refusalSentence({ reason: "replaced-history" }));
		return "failed";
	}
	if (expectedMain && git(["rev-parse", "origin/main"]).out !== expectedMain) {
		console.error(refusalSentence({ reason: "expected-main" }));
		return "failed";
	}
	if (Date.now() >= deadline) return "expired";
	const rebase = runBounded(
		["git", "rebase", "origin/main"],
		Math.min(GIT_TIMEOUT_MS, deadline - Date.now()),
		{
			encoding: "utf8",
			stdio: "inherit",
		},
	);
	if (rebase.status === 0) return "ready";
	git(["rebase", "--abort"]);
	if (rebase.status === TIMED_OUT && Date.now() >= deadline) return "expired";
	console.error(
		rebase.status === TIMED_OUT
			? refusalSentence({
					reason: "gate",
					verdict: { kind: "infrastructure", gate: "rebase" },
				})
			: refusalSentence({ reason: "conflict" }),
	);
	return "failed";
}

function pushOnce(
	head: string,
	dryRun: boolean,
	onCandidate: (timing: CandidateTiming) => void,
	lane: CandidateTiming["lanes"][number],
): {
	outcome: "pushed" | "main-moved" | "failed" | "retry";
	/** Null: preflight never loaded, so no gate judged the change. */
	verdict?: GateVerdict | null;
} {
	const args = [
		"push",
		...(dryRun ? ["--dry-run"] : []),
		"origin",
		`${head}:main`,
	];
	const started = performance.now();
	const load1 = loadavg()[0] ?? 0;
	const push = runBounded(
		["git", ...args],
		pushLoadBudget(CANDIDATE_TIMEOUT_MS, load1),
		{ encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
	);
	const { stdout = "", stderr = "" } = push;
	const gates = gateTimings(stderr);
	const pushMs = Math.round(performance.now() - started);
	const timedOut = push.status === TIMED_OUT;
	if (timedOut)
		gates.push({ name: "git push", outcome: "timed out", ms: pushMs });
	onCandidate({
		lanes: [lane],
		load1,
		pushMs,
		passed: push.status === 0,
		gates,
	});
	if (stdout) console.log(stdout.trim());
	if (stderr) console.error(stderr.trim());
	if (push.status === 0) return { outcome: "pushed" };
	if (timedOut) {
		const landed =
			!dryRun &&
			fetchPushMain().status === 0 &&
			git(["merge-base", "--is-ancestor", head, "origin/main"]).ok;
		return landed
			? { outcome: "pushed" }
			: {
					outcome: "retry",
					verdict: { kind: "infrastructure", gate: "git push" },
				};
	}
	const verdict = pushRejection(`${stdout}\n${stderr}`);
	if (gateTimedOut(verdict, gates)) return { outcome: "retry", verdict };
	// Gates or the remote said no. It was a race only if main moved past us.
	fetchPushMain();
	return git(["merge-base", "--is-ancestor", "origin/main", head]).ok
		? { outcome: "failed", verdict }
		: { outcome: "main-moved" };
}

/** True when the last worktree gc (stamp mtime) is a day old or missing. */
export function gcDue(stampFile: string, now = Date.now()): boolean {
	try {
		return now - statSync(stampFile).mtimeMs >= GC_EVERY_MS;
	} catch {
		return true;
	}
}

function startDailyWorktreeGc(commonDir: string) {
	if (process.env.TEDIX_DEVIN_HEADLESS === "1") return;
	const stamp = join(commonDir, "worktree-gc.stamp");
	if (!gcDue(stamp)) return;
	writeFileSync(stamp, `${new Date().toISOString()}\n`);
	const log = openSync(join(commonDir, "worktree-gc.log"), "w");
	const root = git(["rev-parse", "--show-toplevel"]).out;
	// Run from the main checkout: the pushing worktree is often removed right
	// after the push, which would leave the gc without a working directory.
	spawn(
		process.execPath,
		[
			join(root, "scripts/dev/worktree-gc.ts"),
			"--apply",
			"--base",
			"origin/main",
		],
		{
			cwd: dirname(commonDir),
			detached: true,
			stdio: ["ignore", log, log],
		},
	).unref();
	console.log(
		`push: daily worktree gc started (log: ${join(commonDir, "worktree-gc.log")}).`,
	);
}

async function main() {
	const dryRun = process.argv.includes("--dry-run");
	const expectedIndex = process.argv.indexOf("--expect-main");
	const expectedMain =
		expectedIndex < 0 ? undefined : process.argv[expectedIndex + 1];
	if (expectedIndex >= 0 && !/^[a-f0-9]{40}$/.test(expectedMain ?? ""))
		throw new Error("--expect-main needs an exact SHA");
	const commonDir = resolve(git(["rev-parse", "--git-common-dir"]).out);
	const snapshot = resolve(import.meta.dir, "../..");
	const bootstrapped =
		dirname(snapshot) === join(commonDir, "push-code") &&
		basename(snapshot).startsWith("queue-");
	if (bootstrapped)
		process.once("exit", () =>
			rmSync(snapshot, { recursive: true, force: true }),
		);
	const head = git(["rev-parse", "HEAD"]);
	if (!head.ok) throw new Error(head.err);
	const branch = git(["symbolic-ref", "--quiet", "HEAD"]).out;
	const queueDir = join(commonDir, "push-queue");
	const lockFile = join(commonDir, "push-queue.lock");
	mkdirSync(queueDir, { recursive: true });
	// Zero is understood by existing clients; priority never preempts the holder.
	const launchArrival = process.env.TEDIX_PUSH_QUEUE_ARRIVAL;
	const arrival = process.argv.includes("--priority")
		? 0
		: launchArrival && /^\d+$/.test(launchArrival)
			? Number(launchArrival)
			: Date.now();
	const ticket = join(queueDir, `${arrival}-${process.pid}`);
	// A sandboxed lane cannot integrate or clean peer worktrees.
	const lane =
		expectedMain || process.env.TEDIX_DEVIN_HEADLESS === "1"
			? null
			: snapshotLane(process.cwd(), dryRun);
	const resultsDir = join(commonDir, "push-results");
	mkdirSync(resultsDir, { recursive: true });
	const retryFile = join(commonDir, "push-queue-retries.jsonl");
	const key = ticketKey(process.cwd());
	const resultTicket = join(resultsDir, ticket.slice(queueDir.length + 1));
	if (lane?.branch === null)
		await serveLaneAuthorization(lane, basename(ticket), lockFile);
	const historyFile = join(commonDir, "push-queue-history.jsonl");
	const ticketName = basename(ticket);
	let held = false;
	let heldAt = 0;
	let heldLanes = 0;
	const candidates: CandidateTiming[] = [];
	const retryGroups: string[][] = [];
	let landedSha: string | undefined;
	let trainRefusal: string | undefined;
	const finishTrain = (result: TrainResult): never => {
		if (result.code === 0 && !dryRun) landedSha = result.sha;
		if (result.code !== 0) trainRefusal = result.message;
		rmSync(resultFile(resultTicket), { force: true });
		// Updating this lane's checkout is local bookkeeping after publication.
		release();
		process.exit(finishLane(lane, result, dryRun));
	};
	const releaseLock = () => {
		if (held && readHolder(lockFile)?.pid === process.pid) {
			if (heldLanes)
				try {
					recordTrain(historyFile, {
						startedAt: heldAt,
						finishedAt: Date.now(),
						lanes: heldLanes,
						dryRun,
						candidates,
						...(retryGroups.length > 0 && { retryGroups }),
					});
				} catch {
					// A history write failure cannot change the push result.
				}
			rmSync(lockFile, { force: true });
		}
		held = false;
		heldLanes = 0;
		candidates.length = 0;
		retryGroups.length = 0;
	};
	const release = () => {
		rmSync(ticket, { force: true });
		releaseLock();
	};
	process.on("exit", release);
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
		process.on(signal, () => process.exit(130));
	// The dispatcher withdraws a waiting push whose run it stopped.
	process.on("SIGUSR2", () => {
		console.error(refusalSentence({ reason: "withdrawn" }));
		process.exit(1);
	});

	writeFileSync(ticket, lane ? JSON.stringify(lane) : "", { mode: 0o600 });
	if (bootstrapped) {
		const trailer = (key: string) =>
			git(["log", "-1", `--format=%(trailers:key=${key},valueonly)`, head.out])
				.out;
		const receipt: PushTicket = {
			id: ticketName,
			head: head.out,
			work: trailer("Work-Item"),
			session: trailer("Agent-Session"),
			dryRun,
		};
		const log = launchArrival
			? join(snapshot, "push.log")
			: resolve(git(["rev-parse", "--git-path", "tedix-push.log"]).out);
		// Older clients moved the log before spawning. Check that its latest-log
		// path still names this worker's output before retaining a hard link.
		const file = statSync(log, { throwIfNoEntry: false });
		const output = fstatSync(1);
		if (file?.dev === output.dev && file.ino === output.ino)
			linkSync(log, pushTicketLog(commonDir, ticketName));
		atomicWrite(
			resolve(git(["rev-parse", "--git-path", "tedix-push-ticket"]).out),
			ticketName,
		);
		writePushTicket(commonDir, receipt);
		process.once("exit", (exitCode) =>
			writePushTicket(commonDir, {
				...receipt,
				exitCode,
				landedSha,
				refusal: trainRefusal,
			}),
		);
		console.log(
			`push: ticket ${ticketName}; check with bun run push --status ${ticketName}.`,
		);
	}

	let runCheckedAt = 0;
	let runCheck: Promise<boolean> | undefined;
	let runEnded = false;
	const waitForLock = async () => {
		let lastKey = "";
		let lastPrinted = 0;
		while (true) {
			const result = readResult(resultTicket);
			if (result) finishTrain(result);
			const holder = readHolder(lockFile);
			// A runner lane whose run ended would only cost a train its
			// authorization; leave the queue on joining or while waiting, but
			// never from a running train, where the hook answers for it.
			if (!holder?.lanes?.includes(ticketName)) {
				if (runEnded) {
					console.error(refusalSentence({ reason: "run-ended" }));
					process.exit(1);
				}
				if (
					lane?.authSocket &&
					!runCheck &&
					Date.now() - runCheckedAt >= RUN_CHECK_MS
				) {
					runCheckedAt = Date.now();
					runCheck = laneRunEnded(lane).then((ended) => {
						runEnded = ended;
						runCheck = undefined;
						return ended;
					});
				}
			}
			const tickets = liveTickets(queueDir);
			const ahead = tickets.indexOf(ticketName);
			if (ahead === 0 && !runEnded && tryAcquire(lockFile)) break;
			// Reprint on a new place or holder, otherwise once a minute.
			const key = `${ahead}:${holder?.pid}:${holder?.lanes?.length ?? 0}`;
			const now = Date.now();
			if (key !== lastKey || now - lastPrinted >= 60_000) {
				console.log(
					waitNote({
						ticket: ticketName,
						tickets,
						holder,
						history: readHistory(historyFile),
						now,
					}),
				);
				lastKey = key;
				lastPrinted = now;
			}
			await Bun.sleep(POLL_MS);
		}
	};
	const requeue = async (reason: string) => {
		console.log(`push: ${reason}; keeping ticket ${ticketName} queued.`);
		// A single push rebases its checkout. Its original lane snapshot
		// cannot join a train, but its ticket still holds its place.
		writeFileSync(ticket, "", { mode: 0o600 });
		releaseLock();
		await Bun.sleep(REQUEUE_PAUSE_MS);
	};
	let expectedHead = head.out;
	let recoveringTrain = false;
	queue: for (;;) {
		await waitForLock();
		held = true;
		heldAt = Date.now();
		const deadline = heldAt + PUSH_HOLD_MS;
		if (lane) recoverTrainResults(process.cwd(), commonDir, deadline);
		const recovered = readResult(resultTicket);
		if (recovered) finishTrain(recovered);
		if (
			git(["rev-parse", "HEAD"]).out !== expectedHead ||
			git(["symbolic-ref", "--quiet", "HEAD"]).out !== branch
		) {
			console.error(refusalSentence({ reason: "checkout-changed" }));
			process.exit(1);
		}
		// Snapshot compatible tickets already waiting when the lock frees.
		const train = selectTrain(
			resumeTrain(liveTickets(queueDir), readHistory(historyFile)).map(
				(name) => {
					const file = join(queueDir, name);
					return { file, lane: readLane(file) };
				},
			),
			dryRun,
			(entry) => Date.now() < deadline && laneUnchanged(entry),
		);
		if (lane && train.length > 1 && train[0]?.file === ticket) {
			heldLanes = train.length;
			// A fallback may run several full gates. Never steal a living train's lock
			// on the single-lane timeout; a dead holder is still recoverable.
			writeFileSync(
				lockFile,
				JSON.stringify({
					pid: process.pid,
					startedAt: heldAt,
					train: true,
					lanes: train.map((entry) => entry.file.slice(queueDir.length + 1)),
				} satisfies Holder),
			);
			console.log(`push: lock held; forming train of ${train.length} lanes.`);
			const hooks = {
				onCandidate: (timing: CandidateTiming) => candidates.push(timing),
				onSplit: (groups: string[][]) => retryGroups.push(...groups),
				onFailure: (cwd: string, verdict: GateVerdict) =>
					chargeRejection(retryFile, ticketKey(cwd), verdict),
				onPass: (cwd: string) => {
					recordRetry(retryFile, {
						key: ticketKey(cwd),
						gate: "pass",
						result: "passed",
						at: Date.now(),
					});
				},
			};
			let tickets = train.map((entry) => ({
				...entry,
				result: join(resultsDir, entry.file.slice(queueDir.length + 1)),
			}));
			// The hook authorizes only pushes to the canonical repository.
			const admit = pushesToCanonicalRepo(
				git(["remote", "get-url", "--push", "origin"]).out,
			)
				? (batch: typeof tickets) => {
						const timeLeft = Math.min(
							authorizationAnswerMs(),
							deadline - Date.now(),
						);
						return admitTrainLanes(
							batch,
							(entry) =>
								timeLeft > 0
									? checkQueuedLane(
											process.cwd(),
											basename(entry.file),
											entry.lane,
											timeLeft,
										)
									: Promise.resolve({ late: true }),
							hooks,
							tickets[0],
						);
					}
				: undefined;
			// A normally formed train batches authorization in the hook. Check
			// individual peers only during recovery, so a slow peer can sit out.
			if (recoveringTrain && admit) tickets = await admit(tickets);
			const published = await runTrain(
				process.cwd(),
				commonDir,
				tickets,
				hooks,
				admit,
				deadline,
			);
			if (published) {
				startDailyWorktreeGc(commonDir);
			}
			const result = readResult(resultTicket);
			if (result) finishTrain(result);
			if (!existsSync(ticket))
				throw new Error("train did not return this lane's result");
			if (Date.now() >= deadline)
				console.log(
					`push: queue hold expired; keeping ticket ${ticketName} queued.`,
				);
			recoveringTrain = true;
			releaseLock();
			await Bun.sleep(REQUEUE_PAUSE_MS);
			continue;
		}
		rmSync(ticket, { force: true });
		heldLanes = 1;
		console.log(
			`push: lock held; rebasing onto origin/main${dryRun ? " (dry run)" : ""}.`,
		);

		for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
			const integrationStarted = performance.now();
			const integration = fetchAndRebase(deadline, expectedMain);
			if (integration === "failed") process.exit(1);
			if (integration === "expired") {
				await requeue("queue hold expired");
				continue queue;
			}
			const rebased = git(["rev-parse", "HEAD"]);
			if (!rebased.ok) throw new Error(rebased.err);
			expectedHead = rebased.out;
			if (Date.now() >= deadline) {
				await requeue("queue hold expired");
				continue queue;
			}
			const outcome = pushOnce(
				rebased.out,
				dryRun,
				(timing) => candidates.push(timing),
				{
					ticket: ticketName,
					integrationMs: Math.round(performance.now() - integrationStarted),
					result: "included",
				},
			);
			if (outcome.outcome === "pushed") {
				if (!dryRun) landedSha = rebased.out;
				recordRetry(retryFile, {
					key,
					gate: "pass",
					result: "passed",
					at: Date.now(),
				});
				console.log(
					dryRun
						? "push: dry run passed; nothing pushed."
						: "push: pushed to main.",
				);
				if (!dryRun) {
					startDailyWorktreeGc(commonDir);
				}
				process.exit(0);
			}
			if (outcome.outcome === "retry") {
				await requeue(`${outcome.verdict?.gate} timed out`);
				continue queue;
			}
			if (outcome.outcome === "failed") {
				console.error(
					outcome.verdict
						? chargeRejection(retryFile, key, outcome.verdict)
						: refusalSentence({ reason: "dependencies" }),
				);
				process.exit(1);
			}
			if (attempt < MAX_RETRIES)
				console.log(
					`push: main moved elsewhere; rebasing and retrying (${attempt + 1}/${MAX_RETRIES}).`,
				);
		}
		console.error(refusalSentence({ reason: "main-moving" }));
		process.exit(1);
	}
}

function pushStatus(id?: string): number {
	if (id !== undefined) {
		const common = resolve(git(["rev-parse", "--git-common-dir"]).out);
		const ticket = readPushTicket(common, id);
		if (!ticket) {
			console.error(
				validPushTicket(id)
					? `push: unknown ticket ${id}.`
					: "push: invalid ticket ID.",
			);
			return 1;
		}
		const state = pushTicketState(ticket);
		if (state === "failed" || state === "interrupted") {
			console.error(pushTicketRefusal(common, ticket));
			console.error(`push: log: ${pushTicketLog(common, id)}`);
			return 1;
		}
		console.log(
			`push: ticket ${id} ${state === "pending" ? "is waiting for landing" : ticket.dryRun ? "passed its dry run" : `pushed to main${ticket.landedSha ? ` at ${ticket.landedSha}` : ""}`}; log: ${pushTicketLog(common, id)}`,
		);
		return state === "pending" ? 2 : 0;
	}
	const head = git(["rev-parse", "HEAD"]);
	if (!head.ok) throw new Error(head.err);
	const fetch = fetchPushMain();
	if (fetch.status !== 0) {
		console.error(fetch.stderr || fetch.error?.message || "git fetch failed");
		return 1;
	}
	const landed = git(["merge-base", "--is-ancestor", head.out, "origin/main"]);
	if (landed.ok) {
		console.log(`push: ${head.out} is on origin/main.`);
		return 0;
	}
	if (landed.err) {
		console.error(landed.err);
		return 1;
	}
	console.log(`push: ${head.out} is not on origin/main.`);
	const log = resolve(git(["rev-parse", "--git-path", "tedix-push.log"]).out);
	if (existsSync(log)) console.log(`push: see the latest push log at ${log}.`);
	return 1;
}

if (import.meta.main) {
	const status = process.argv.indexOf("--status");
	if (status !== -1) process.exit(pushStatus(process.argv[status + 1]));
	if (!process.env.TEDIX_PUSH_QUEUE_SNAPSHOT)
		process.exit(await runCurrentQueue());
	try {
		await main();
	} catch (error) {
		console.error(error);
		process.exit(1);
	}
}
