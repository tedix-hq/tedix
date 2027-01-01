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
 * single ticket keeps the original rebase/push path; when its fetch or rebase
 * times out it keeps its place and retries up to five times. Waiting sessions
 * print their place and an estimate from recent lock holds
 * (push-queue-history.jsonl).
 *
 * `--assigned <request file>` publishes a tedi's commit for the runner. It
 * takes its turn like any other push but never joins a train and never runs
 * the pre-push hook, which would run the commit's code; see assigned-publish.ts.
 *
 * When the rebase makes the generated MCP tool lists stale, the queue rebuilds
 * them and amends the last commit, unless any other tracked file also changed.
 * Editor builds that both sides changed take main's copy during the rebase and
 * are then rebuilt and amended the same way.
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
import { detachedGitEnv } from "../oss/git-env";
import { fetchPushMain } from "./push-fetch";
import {
	EDITOR_BUILDS,
	isOfficeEditorInput,
	OFFICE_EDITORS,
	rebaseOntoMain,
} from "./push-rebase";
import {
	CANDIDATE_TIMEOUT_MS,
	GIT_TIMEOUT_MS,
	PUSH_HOLD_MS,
	PublishTimeout,
	pushLoadBudget,
	runBounded,
	startupGit,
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
	type PublishReport,
	type PushTicket,
} from "./push-ticket";
import {
	pushRejection,
	refusalSentence,
	type GateVerdict,
} from "./push-gate-failure";
import { gateTimedOut, gateTimings } from "./push-gate-timing";
import {
	chargeRejection,
	readHistory,
	recordRetry,
	recordTrain,
	resumeTrain,
	selectTrain,
	waitNote,
	type Holder,
} from "./push-queue-history";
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
import type { CandidateTiming, TrainResult } from "./push-train-types";

const POLL_MS = 2000;
const REQUEUE_PAUSE_MS = 5000;
/** How often a waiting runner lane asks its own CLI whether its run ended. */
const RUN_CHECK_MS = 2 * 60_000;
const MAX_RETRIES = 2;
/** How often one ticket goes back in the queue after its fetch or rebase timed out. */
const MAX_GIT_TIMEOUT_RETRIES = 5;
const MCP_TOOL_LISTS = [
	"packages/api-contract/src/generated/contract-mcp-routes.ts",
	"packages/api-contract/src/generated/curated-mcp-tool-names.ts",
	"apps/mcp/src/mcp/aggregate-tedi-catalog.generated.json",
];
export const GC_EVERY_MS = 24 * 60 * 60 * 1000;

export function ticketKey(cwd: string, readGit = git): string {
	const workItem =
		process.env.TEDIX_WORK_ID?.trim() ||
		readGit(["log", "-1", "--format=%B"], false, cwd).out.match(
			/^Work-Item:\s*(\S+)/m,
		)?.[1] ||
		"unassigned";
	return `${resolve(cwd)}|${workItem}`;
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

function rebuildMcpToolLists(timeoutMs: number): string | undefined {
	const before = git(["status", "--porcelain", "--", ...MCP_TOOL_LISTS]);
	if (!before.ok || before.out)
		return "Push refused: commit or stash edits to the MCP tool lists before rebuilding them.";
	const generation = runBounded(
		[process.execPath, "run", "mcp:generate"],
		timeoutMs,
		{ encoding: "utf8", stdio: "inherit" },
	);
	if (generation.status !== 0)
		return "Push refused: MCP tool lists could not be rebuilt; fix the error above and run bun run push again.";
	return amendRebuilt(MCP_TOOL_LISTS, "MCP tool lists");
}

function rebuildEditorClients(deadline: number): string | undefined {
	const before = git(["status", "--porcelain", "--", ...EDITOR_BUILDS]);
	if (!before.ok || before.out)
		return "Push refused: commit or stash edits to the office editor builds before rebuilding them.";
	const run = (script: string, stdio: "pipe" | "inherit") =>
		runBounded(
			[process.execPath, "run", "--cwd", "apps/os", script],
			Math.max(1, deadline - Date.now()),
			{ encoding: "utf8", stdio },
		).status;
	for (const editor of OFFICE_EDITORS) {
		if (run(`${editor}:check`, "pipe") === 0) continue;
		if (run(`${editor}:generate`, "inherit") !== 0) {
			// The generated paths were clean before this push touched them.
			const restored = git(["restore", "--worktree", "--", ...EDITOR_BUILDS]);
			const recovery = restored.ok
				? ""
				: " and check git status for partial generated files";
			return `Push refused: the ${editor} editor could not be rebuilt; fix the build error above${recovery} before running bun run push again.`;
		}
	}
	return amendRebuilt(EDITOR_BUILDS, "editor builds");
}

/** Adds rebuilt generated files to the last commit, when nothing else changed. */
function amendRebuilt(
	files: readonly string[],
	name: string,
): string | undefined {
	const paths = files.map((file) => `:(top)${file}`);
	const after = git(["status", "--porcelain", "--", ...paths]);
	if (!after.ok || (after.out && !git(["add", "--", ...paths]).ok))
		return `Push refused: could not stage the rebuilt ${name}.`;
	if (!after.out) return;
	const stop = (why: string) =>
		`Push stopped: rebuilt ${name} are staged, but ${why}; amend your commit and run bun run push again.`;
	const others = git([
		"status",
		"--porcelain",
		"--untracked-files=no",
		"--",
		":/",
		...files.map((file) => `:(top,exclude)${file}`),
	]);
	if (!others.ok || others.out)
		return stop(
			`other files are staged or changed (${
				others.out
					.split("\n")
					.map((line) => line.trim().replace(/^\S+\s+/, ""))
					.join(", ") || "git status failed"
			})`,
		);
	// Amending with no commit of our own would rewrite a commit already on main.
	const own = git(["rev-list", "--count", "origin/main..HEAD"]);
	if (!own.ok || own.out === "0") return stop("you have no commit to amend");
	// The commit already passed its hooks; skipping them keeps its message as is.
	const amend = runBounded(
		["git", "commit", "--amend", "--no-edit", "--no-verify"],
		GIT_TIMEOUT_MS,
		{ encoding: "utf8", stdio: "inherit" },
	);
	if (amend.status !== 0) return stop("git commit --amend failed");
	console.log(`push: added the rebuilt ${name} to your last commit.`);
}

function fetchAndRebase(
	deadline: number,
	expectedMain?: string,
):
	| "ready"
	| "regenerate"
	| "expired"
	| "failed"
	| { timedOut: "git fetch" | "git rebase" } {
	if (Date.now() >= deadline) return "expired";
	const fetch = fetchPushMain(
		process.cwd(),
		process.env,
		Math.min(deadline, Date.now() + GIT_TIMEOUT_MS),
	);
	if (fetch.stderr) process.stderr.write(fetch.stderr);
	if (fetch.status === TIMED_OUT)
		return Date.now() >= deadline ? "expired" : { timedOut: "git fetch" };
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
	const rebase = rebaseOntoMain(
		Math.min(GIT_TIMEOUT_MS, deadline - Date.now()),
	);
	if (rebase === "ready" || rebase === "regenerate") return rebase;
	if (rebase === "timed-out")
		return Date.now() >= deadline ? "expired" : { timedOut: "git rebase" };
	console.error(
		refusalSentence({
			reason: rebase === "conflict" ? "conflict" : "rebase-unrestored",
		}),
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
	const requestIndex = process.argv.indexOf("--assigned");
	const startupStarted = Date.now();
	const startupDeadline = Math.min(
		startupStarted + 3 * 60_000,
		Number(process.env.TEDIX_PUSH_QUEUE_STARTUP_DEADLINE) || Infinity,
	);
	const readGit = (args: string[], env = process.env) => {
		const result = startupGit(args, { encoding: "utf8", env }, startupDeadline);
		return {
			status: result.status,
			ok: result.status === 0,
			out: result.stdout?.trim() ?? "",
			err: result.stderr?.trim() || result.error?.message || "",
		};
	};
	const requireGit = (args: string[]) => {
		const result = readGit(args);
		if (!result.ok) throw new Error(result.err || `git ${args[0]} failed`);
		return result.out;
	};
	const commonDir = resolve(requireGit(["rev-parse", "--git-common-dir"]));
	const snapshot = resolve(import.meta.dir, "../..");
	const bootstrapped =
		dirname(snapshot) === join(commonDir, "push-code") &&
		basename(snapshot).startsWith("queue-");
	if (bootstrapped)
		process.once("exit", () =>
			rmSync(snapshot, { recursive: true, force: true }),
		);
	const assigned =
		requestIndex < 0
			? undefined
			: (await import("./assigned-publish")).assignedPublish({
					cwd: process.cwd(),
					common: commonDir,
					requestFile: process.argv[requestIndex + 1]!,
					acquire: tryAcquire,
				});
	const head = requireGit(["rev-parse", assigned?.request.head ?? "HEAD"]);
	const branch = assigned
		? ""
		: readGit(["symbolic-ref", "--quiet", "HEAD"]).out;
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
	// A sandboxed lane cannot integrate or clean peer worktrees. A train runs
	// the normal gates, so an assigned commit never offers itself to one.
	const lane =
		assigned || expectedMain || process.env.TEDIX_DEVIN_HEADLESS === "1"
			? null
			: snapshotLane(process.cwd(), dryRun, (args) =>
					readGit(args, detachedGitEnv()),
				);
	const rebuildMcp =
		!assigned &&
		readGit([
			"diff",
			"--name-only",
			"origin/main...HEAD",
			"--",
			"packages/api-contract/src/contracts",
			"packages/api-contract/src/schemas",
			"packages/api-contract/src/utils",
			...MCP_TOOL_LISTS,
		]).out !== "";
	const resultsDir = join(commonDir, "push-results");
	mkdirSync(resultsDir, { recursive: true });
	const retryFile = join(commonDir, "push-queue-retries.jsonl");
	const key = ticketKey(process.cwd(), (args) => readGit(args));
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
	let refusal: string | undefined;
	let publishReport: PublishReport | undefined;
	const finishTrain = (result: TrainResult): never => {
		if (result.code === 0 && !dryRun) landedSha = result.sha;
		if (result.code !== 0) refusal = result.message;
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

	const enqueue = () =>
		// These lanes stage changes in the caller's checkout after rebasing.
		writeFileSync(ticket, lane && !rebuildMcp ? JSON.stringify(lane) : "", {
			mode: 0o600,
		});
	if (bootstrapped) {
		const trailer = (key: string) =>
			requireGit([
				"log",
				"-1",
				`--format=%(trailers:key=${key},valueonly)`,
				head,
			]);
		const receipt: PushTicket = {
			id: ticketName,
			head,
			work: trailer("Work-Item"),
			session: trailer("Agent-Session"),
			dryRun,
			assigned: assigned && true,
		};
		const log = launchArrival
			? join(snapshot, "push.log")
			: resolve(requireGit(["rev-parse", "--git-path", "tedix-push.log"]));
		const pointer = resolve(
			requireGit(["rev-parse", "--git-path", "tedix-push-ticket"]),
		);
		// Older clients moved the log before spawning. Check that its latest-log
		// path still names this worker's output before retaining a hard link.
		const file = statSync(log, { throwIfNoEntry: false });
		const output = fstatSync(1);
		if (file?.dev === output.dev && file.ino === output.ino)
			linkSync(log, pushTicketLog(commonDir, ticketName));
		// An assigned commit joins the queue once its checks have passed.
		if (!assigned) enqueue();
		atomicWrite(pointer, ticketName);
		writePushTicket(commonDir, receipt);
		process.once("exit", (exitCode) =>
			writePushTicket(commonDir, {
				...receipt,
				exitCode,
				landedSha,
				refusal,
				publish: publishReport,
			}),
		);
		console.log(
			`push: ticket ${ticketName}; check with bun run push --status ${ticketName}.`,
		);
	} else if (!assigned) enqueue();

	const notPublished = (report: PublishReport): never => {
		publishReport = report;
		if (report.result === "deferred")
			console.error(`push: ${report.reason}; deferring publication.`);
		else {
			refusal = `Push refused: ${report.reason?.split("\n")[0]}`.slice(0, 400);
			console.error(refusal);
		}
		process.exit(1);
	};
	if (assigned) {
		const problem = await assigned.beforeQueue();
		if (problem) notPublished(problem);
		enqueue();
	}

	let runCheckedAt = 0;
	let runCheck: Promise<boolean> | undefined;
	let runEnded = false;
	const checkRun = assigned
		? async () => {
				const off = await assigned.switchedOff();
				return off ? notPublished(off) : false;
			}
		: lane?.authSocket
			? () => laneRunEnded(lane)
			: undefined;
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
					checkRun &&
					!runCheck &&
					Date.now() - runCheckedAt >= RUN_CHECK_MS
				) {
					runCheckedAt = Date.now();
					runCheck = checkRun().then((ended) => {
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
	let expectedHead = head;
	let recoveringTrain = false;
	let gitTimeouts = 0;
	// Outlives a requeue: the next rebase has no conflict left to report it.
	let staleEditors = false;
	queue: for (;;) {
		await waitForLock();
		held = true;
		heldAt = Date.now();
		const deadline = heldAt + PUSH_HOLD_MS;
		if (lane) recoverTrainResults(process.cwd(), commonDir, deadline);
		const recovered = readResult(resultTicket);
		if (recovered) finishTrain(recovered);
		if (
			!assigned &&
			(git(["rev-parse", "HEAD"]).out !== expectedHead ||
				git(["symbolic-ref", "--quiet", "HEAD"]).out !== branch)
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
		if (assigned) {
			const published = await assigned.publish(deadline);
			if (published?.landedSha) {
				({ landedSha, report: publishReport } = published);
				console.log(`push: pushed to main; pushed SHA ${landedSha}.`);
				process.exit(0);
			}
			if (published) notPublished(published.report);
			if (gitTimeouts++ === MAX_GIT_TIMEOUT_RETRIES)
				notPublished({
					result: "stopped",
					reason: "origin/main could not be reached",
				});
			await requeue("origin/main did not answer");
			continue;
		}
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
			if (integration === "regenerate") staleEditors = true;
			else if (integration !== "ready") {
				if (gitTimeouts++ === MAX_GIT_TIMEOUT_RETRIES) {
					console.error(
						refusalSentence({
							reason: "git-timeout",
							command: integration.timedOut,
							tries: gitTimeouts,
						}),
					);
					process.exit(1);
				}
				await requeue(
					`${integration.timedOut} timed out (retry ${gitTimeouts}/${MAX_GIT_TIMEOUT_RETRIES})`,
				);
				continue queue;
			}
			let rebased = git(["rev-parse", "HEAD"]);
			if (!rebased.ok) throw new Error(rebased.err);
			expectedHead = rebased.out;
			if (Date.now() >= deadline) {
				await requeue("queue hold expired");
				continue queue;
			}
			const changed = git([
				"diff",
				"--name-only",
				"--no-renames",
				"-z",
				"origin/main",
				rebased.out,
			]);
			if (!changed.ok) throw new Error(changed.err);
			const rebuildEditors =
				staleEditors || changed.out.split("\0").some(isOfficeEditorInput);
			if (rebuildEditors || rebuildMcp) {
				refusal =
					(rebuildMcp
						? rebuildMcpToolLists(deadline - Date.now())
						: undefined) ??
					(rebuildEditors ? rebuildEditorClients(deadline) : undefined);
				if (refusal) {
					console.error(refusal);
					process.exit(1);
				}
				staleEditors = false;
				// The rebuild may have amended the commit this push sends.
				rebased = git(["rev-parse", "HEAD"]);
				if (!rebased.ok) throw new Error(rebased.err);
				expectedHead = rebased.out;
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
	try {
		if (!process.env.TEDIX_PUSH_QUEUE_SNAPSHOT)
			process.exit(await runCurrentQueue());
		await main();
	} catch (error) {
		console.error(error instanceof PublishTimeout ? error.message : error);
		process.exit(error instanceof PublishTimeout ? TIMED_OUT : 1);
	}
}
