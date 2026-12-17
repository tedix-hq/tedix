import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { loadavg } from "node:os";
import { basename, join } from "node:path";
import { detachedGitEnv } from "../oss/git-env";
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
	authorizationFailure,
	pushRejection,
	refusalSentence,
	WORK_AUTHORIZATION_GATE,
	type GateVerdict,
} from "./push-gate-failure";

export type Lane = {
	version: 1;
	cwd: string;
	head: string;
	base: string;
	/** null pins a detached HEAD, as used by dispatcher worktrees. */
	branch: string | null;
	dryRun: boolean;
	agentSession?: string;
	authSocket?: string;
};
export type TrainTicket = { file: string; result: string; lane: Lane };
export type TrainResult = { code: number; sha?: string; message: string };
export type CandidateTiming = {
	lanes: {
		ticket: string;
		integrationMs: number;
		result: "included" | Skip["reason"];
	}[];
	load1: number;
	pushMs: number;
	passed: boolean;
	gates: { name: string; outcome: string; ms: number }[];
};
export type RetryHooks = {
	/** Records the lane's failure as the verdict warrants; returns its refusal sentence. */
	onFailure: (cwd: string, verdict: GateVerdict) => string;
	onPass: (cwd: string) => void;
	onCandidate?: (timing: CandidateTiming) => void;
};

export function gateTimings(stderr: string): CandidateTiming["gates"] {
	const timings: CandidateTiming["gates"] = [];
	const prefix = "pre-push-timing: ";
	for (const line of stderr.split("\n")) {
		if (!line.startsWith(prefix)) continue;
		try {
			const { name, outcome, ms } = JSON.parse(line.slice(prefix.length));
			if (
				typeof name === "string" &&
				typeof outcome === "string" &&
				Number.isFinite(ms)
			)
				timings.push({ name, outcome, ms });
		} catch {
			// Diagnostics do not decide whether a push passed.
		}
	}
	return timings;
}

export function gateTimedOut(
	verdict: GateVerdict | null | undefined,
	gates: CandidateTiming["gates"],
): boolean {
	return (
		verdict?.kind === "infrastructure" &&
		(verdict.timedOut === true ||
			gates.some(
				({ name, outcome }) => name === verdict.gate && outcome === "timed out",
			))
	);
}

function git(
	cwd: string,
	args: string[],
	ranges?: string[],
	peers?: Record<string, string>,
	timeoutMs?: number,
) {
	const options = {
		cwd,
		env: {
			...detachedGitEnv(),
			TEDIX_PUSH_TRAIN_RANGES: JSON.stringify(ranges ?? []),
			TEDIX_PUSH_TRAIN_PEERS:
				peers && Object.keys(peers).length ? JSON.stringify(peers) : "",
		},
		encoding: "utf8" as const,
		maxBuffer: 16 * 1024 * 1024,
	};
	if (timeoutMs !== undefined && timeoutMs <= 0)
		return { ok: false, status: TIMED_OUT, out: "", err: "" };
	const command = args[0] === "-c" ? args[2] : args[0];
	const handlesChildren = [
		"worktree",
		"checkout",
		"cherry-pick",
		"reset",
		"push",
	].includes(command!);
	const result =
		timeoutMs === undefined || !handlesChildren
			? spawnSync("git", args, {
					...options,
					timeout: Math.min(5000, timeoutMs ?? 5000),
					killSignal: "SIGKILL",
				})
			: runBounded(["git", ...args], timeoutMs, options);
	return {
		ok: result.status === 0,
		status: result.signal === "SIGKILL" ? TIMED_OUT : result.status,
		out: result.stdout?.trim() ?? "",
		err: result.stderr?.trim() ?? "",
	};
}

// Git and checkout hooks can print paths, credentials, or arbitrary text.
// Report known causes without copying that output into the receipt.
function worktreeFailure({ status, err }: ReturnType<typeof git>) {
	const locked = /unable to create [^\r\n]+\.lock['"]?: file exists/i.test(err);
	const busy = /resource temporarily unavailable|device or resource busy/i.test(
		err,
	);
	const causes = [
		[
			/no space left on device|disk quota exceeded/i,
			"the filesystem is out of space or quota",
		],
		[
			/permission denied|operation not permitted|read-only file system/i,
			"the filesystem denied a write",
		],
		[
			/invalid reference|not a valid object name|bad object/i,
			"the requested commit could not be resolved",
		],
		[
			/already exists|already registered|already checked out/i,
			"the worktree path is already in use",
		],
		[
			/unable to checkout|could not check out|index file/i,
			"Git could not finish the checkout",
		],
	] as const;
	let cause: string =
		causes.find(([pattern]) => pattern.test(err))?.[1] ??
		"Git did not report a recognized cause";
	if (status === TIMED_OUT) cause = "Git timed out";
	else if (locked) cause = "a Git lock already exists";
	else if (busy) cause = "a filesystem resource is temporarily busy";
	return {
		timedOut: status === TIMED_OUT,
		transient: status === TIMED_OUT || locked || busy,
		detail: `Git exit status ${status ?? "unavailable"}: ${cause}`,
	};
}

function checkoutBranch(cwd: string) {
	const branch = git(cwd, ["symbolic-ref", "-q", "HEAD"]);
	return branch.ok ? branch.out : branch.status === 1 ? null : undefined;
}

function clean(cwd: string) {
	const status = git(cwd, ["--no-optional-locks", "status", "--porcelain"]);
	return status.ok && !status.out;
}

export function snapshotLane(cwd: string, dryRun: boolean): Lane | null {
	const head = git(cwd, ["rev-parse", "HEAD"]);
	const base = git(cwd, ["merge-base", "HEAD", "origin/main"]);
	const branch = checkoutBranch(cwd);
	if (!head.ok || !base.ok || branch === undefined || !clean(cwd)) return null;
	// Keep merge histories on the established single-lane rebase path.
	const merges = git(cwd, ["rev-list", "--merges", `${base.out}..${head.out}`]);
	if (!merges.ok || merges.out) return null;
	return {
		version: 1,
		cwd,
		head: head.out,
		base: base.out,
		branch,
		dryRun,
		agentSession: process.env.TEDIX_AGENT_SESSION?.trim() || undefined,
	};
}

export function readLane(file: string): Lane | null {
	try {
		const lane = JSON.parse(readFileSync(file, "utf8"));
		return lane.version === 1 &&
			typeof lane.cwd === "string" &&
			/^[a-f0-9]{40}$/.test(lane.head) &&
			/^[a-f0-9]{40}$/.test(lane.base) &&
			(lane.branch === null || typeof lane.branch === "string") &&
			(lane.agentSession === undefined ||
				typeof lane.agentSession === "string") &&
			(lane.authSocket === undefined || typeof lane.authSocket === "string") &&
			typeof lane.dryRun === "boolean"
			? lane
			: null;
	} catch {
		return null;
	}
}

export function laneUnchanged(lane: Lane): boolean {
	return (
		git(lane.cwd, ["rev-parse", "HEAD"]).out === lane.head &&
		checkoutBranch(lane.cwd) === lane.branch &&
		clean(lane.cwd)
	);
}

export function resultFile(ticket: string): string {
	return `${ticket}.json`;
}

export function writeResult(ticket: string, result: TrainResult) {
	const file = resultFile(ticket);
	writeFileSync(`${file}.tmp`, JSON.stringify(result));
	renameSync(`${file}.tmp`, file);
}

export function readResult(ticket: string): TrainResult | null {
	try {
		return JSON.parse(readFileSync(resultFile(ticket), "utf8"));
	} catch {
		return null;
	}
}

/** Recover receipts only after proving that the prepared candidate reached main. */
export function recoverTrainResults(
	cwd: string,
	commonDir: string,
	deadline = Date.now() + GIT_TIMEOUT_MS,
) {
	const journals = readdirSync(commonDir).filter((name) =>
		/^push-train-.*\.json$/.test(name),
	);
	if (
		!journals.length ||
		fetchPushMain(
			cwd,
			detachedGitEnv(),
			Math.min(deadline, Date.now() + GIT_TIMEOUT_MS),
		).status !== 0
	)
		return;
	for (const name of journals) {
		if (Date.now() >= deadline) return;
		const file = join(commonDir, name);
		const journal = JSON.parse(readFileSync(file, "utf8")) as {
			head: string;
			accepted: { ticket: TrainTicket; sha: string }[];
		};
		if (
			!git(
				cwd,
				["merge-base", "--is-ancestor", journal.head, "origin/main"],
				undefined,
				undefined,
				Math.min(5000, deadline - Date.now()),
			).ok
		)
			continue;
		for (const { ticket, sha } of journal.accepted) {
			writeResult(ticket.result, {
				code: 0,
				sha,
				message: "recovered published train",
			});
			rmSync(ticket.file, { force: true });
		}
		rmSync(file);
	}
}

export function finishLane(
	lane: Lane | null,
	result: TrainResult,
	dryRun: boolean,
): number {
	// A refusal is already one whole sentence for the lane to copy.
	if (result.code !== 0) console.error(result.message);
	else
		console.log(
			`push: ${result.message}${result.sha ? `; pushed SHA ${result.sha}` : ""}.`,
		);
	if (result.code === 0 && result.sha && !dryRun && lane) {
		if (
			!laneUnchanged(lane) ||
			!git(
				lane.cwd,
				["reset", "--keep", result.sha],
				undefined,
				undefined,
				GIT_TIMEOUT_MS,
			).ok
		)
			console.log(
				"push: checkout changed while queued; left it intact. Reconcile with the pushed SHA before further work.",
			);
	}
	return result.code;
}

/** Batches at or below this size fall back lane by lane; larger ones split in half. */
export const LINEAR_FALLBACK_MAX = 3;

/**
 * Arrival-ordered halves for a rejected candidate. One red lane among n costs
 * about 1 + 2·log2(n) gate runs instead of 1 + n; batches of up to
 * LINEAR_FALLBACK_MAX lanes go one by one, where that is no worse.
 */
export function splitRejected<T>(batch: T[]): T[][] {
	if (batch.length <= LINEAR_FALLBACK_MAX) return batch.map((item) => [item]);
	const middle = Math.ceil(batch.length / 2);
	return [batch.slice(0, middle), batch.slice(middle)];
}

/** Gate logs the hook's truncated output points to ("full log: <path>"). */
export function fullGateLogs(output: string): string {
	let text = "";
	for (const [, path] of output.matchAll(/full log: (\S+)/g)) {
		try {
			text += `\n${readFileSync(path!, "utf8")}`;
		} catch {
			// A removed log only means less to match against.
		}
	}
	return text;
}

const escapeRegExp = (text: string) =>
	text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Lanes whose changed files a failed gate names. Only a strict subset is a
 * useful lead: when every lane or none matches, the caller halves instead.
 */
export function suspectLanes<T>(
	lanes: { lane: T; files: string[] }[],
	failure: string,
): T[] {
	return lanes
		.filter(({ files }) =>
			files.some((file) =>
				new RegExp(
					`(?<![\\w./@+-])${escapeRegExp(file)}(?![\\w-]|\\.\\w)`,
				).test(failure),
			),
		)
		.map(({ lane }) => lane);
}

type Skip = { ticket: TrainTicket; reason: "conflict" | "scan" | "timeout" };
type Attempt = {
	pushed: boolean;
	accepted: { ticket: TrainTicket; sha: string }[];
	skipped: Skip[];
	authorization?: { ticket: TrainTicket; detail: string; unavailable?: true };
	requeue?: string;
	/** Null: preflight never loaded, so no gate judged the candidate. */
	verdict?: GateVerdict | null;
	/** What the failed push printed, with the full gate logs it points to. */
	failure?: string;
};

const UNJUDGED: GateVerdict = { kind: "change", gate: "pre-push gates" };
const UNREACHABLE = refusalSentence({ reason: "fetch" });
const CHECKOUT_RECOVERY_MS = 60_000;
const SKIP_MESSAGES: Record<Skip["reason"], string> = {
	conflict: refusalSentence({ reason: "conflict" }),
	scan: refusalSentence({ reason: "secret-scan" }),
	timeout: "Push timed out integrating this lane or scanning its commits.",
};
/** One lane's refusal: charged through the queue's hook when there is one. */
const rejectLane = (
	hooks: RetryHooks | undefined,
	cwd: string,
	verdict: GateVerdict,
) =>
	hooks?.onFailure(cwd, verdict) ??
	refusalSentence({ reason: "gate", verdict });

export type LaneAdmission = { denied?: string; late?: true };

/**
 * Before each candidate's gates, every lane's own process authorizes its
 * commit, all at once. A refused lane fails here instead of after the gates,
 * where its refusal would re-gate the rest. A lane without an answer in time
 * keeps its queue place for a later train. The holder authorizes itself in
 * the hook before any gate runs.
 */
export async function admitTrainLanes(
	tickets: TrainTicket[],
	check: (ticket: TrainTicket) => Promise<LaneAdmission>,
	retryHooks?: RetryHooks,
	holder = tickets[0],
): Promise<TrainTicket[]> {
	const answers = await Promise.all(
		tickets.map((ticket): Promise<LaneAdmission> =>
			ticket !== holder && ticket.lane.authSocket
				? check(ticket)
				: Promise.resolve({}),
		),
	);
	const admitted: TrainTicket[] = [];
	tickets.forEach((ticket, index) => {
		const { denied, late } = answers[index]!;
		const name = basename(ticket.file);
		if (denied !== undefined) {
			console.log(
				`push: left ${name} out of this train; Work authorization refused it before the gates.`,
			);
			writeResult(ticket.result, {
				code: 1,
				message: rejectLane(retryHooks, ticket.lane.cwd, {
					kind: "change",
					gate: WORK_AUTHORIZATION_GATE,
					detail: denied.replace(/\s+/g, " ").trim().slice(0, 400),
				}),
			});
			rmSync(ticket.file, { force: true });
		} else if (late)
			console.log(
				`push: left ${name} out of this train; its authorization did not answer in time, so it keeps its place.`,
			);
		else admitted.push(ticket);
	});
	return admitted;
}

/**
 * One normal push/hook per candidate. A lane that conflicts or fails the
 * per-commit scan is left out and retried alone after the rest; a rejected
 * candidate is split (splitRejected) and each part re-gated from fresh main.
 */
export async function runTrain(
	cwd: string,
	commonDir: string,
	tickets: TrainTicket[],
	retryHooks?: RetryHooks,
	/** Re-admits a re-gated candidate's lanes, whose runs may have ended since. */
	readmit?: (batch: TrainTicket[]) => Promise<TrainTicket[]>,
	deadline = Date.now() + PUSH_HOLD_MS,
): Promise<boolean> {
	if (!tickets.length) return false;
	const complete = (ticket: TrainTicket, result: TrainResult) => {
		// Results are outside the ticket directory: old queue binaries must not
		// mistake them for waiting processes during a rolling upgrade.
		writeResult(ticket.result, result);
		rmSync(ticket.file, { force: true });
	};
	const remaining = () => deadline - Date.now();
	if (remaining() <= 0) return false;
	// Vite cannot load workspace tests from Git's metadata directory.
	const worktreeRoot = join(commonDir, "..", ".worktrees");
	mkdirSync(worktreeRoot, { recursive: true });
	let published = false;
	const trainGit = (cwd: string, args: string[], budget = GIT_TIMEOUT_MS) =>
		git(cwd, args, undefined, undefined, Math.min(budget, remaining()));
	const removeIntegration = (path: string) => {
		// A checkout hook or timeout can leave a registered, locked worktree.
		// Only remove the fresh directory allocated for this setup attempt.
		git(
			cwd,
			["worktree", "remove", "--force", "--force", path],
			undefined,
			undefined,
			GIT_TIMEOUT_MS,
		);
		rmSync(path, { recursive: true, force: true });
	};
	const createIntegration = (recoverCheckout = false) => {
		const path = mkdtempSync(join(worktreeRoot, "push-train-"));
		const setupDeadline =
			Date.now() + (recoverCheckout ? CHECKOUT_RECOVERY_MS : GIT_TIMEOUT_MS);
		const load1 = loadavg()[0] ?? 0;
		const phase = (name: string, dir: string, args: string[]) => {
			const start = performance.now();
			const result = trainGit(dir, args, setupDeadline - Date.now());
			console.log(
				`push: integration worktree ${name} took ${Math.round(performance.now() - start)} ms (Git exit status ${result.status ?? "unavailable"}, load ${load1.toFixed(1)}).`,
			);
			return result;
		};
		// Start at the known push base to avoid writing the first lane's
		// changes only to undo them before the candidate's fresh-main reset.
		const registration = phase("registration", cwd, [
			"worktree",
			"add",
			"--detach",
			"--no-checkout",
			path,
			"refs/remotes/origin/main",
		]);
		const result = registration.ok
			? phase("checkout", path, [
					"-c",
					`checkout.workers=${recoverCheckout ? 1 : 4}`,
					"checkout",
					"--force",
					"--detach",
					"HEAD",
				])
			: registration;
		if (result.ok) return { path };
		removeIntegration(path);
		const failure = worktreeFailure(result);
		return {
			failure: {
				...failure,
				checkoutTimedOut: registration.ok && result.status === TIMED_OUT,
				detail: `${registration.ok ? "checkout" : "registration"}: ${failure.detail}`,
			},
		};
	};
	let setup = createIntegration();
	if (setup.failure?.transient && remaining() > 0) {
		console.log(
			`push: integration worktree setup failed (${setup.failure.detail}); retrying once.`,
		);
		tickets = tickets.filter((ticket) => {
			if (!existsSync(ticket.file)) return false;
			if (laneUnchanged(ticket.lane)) return true;
			complete(ticket, {
				code: 1,
				message: refusalSentence({ reason: "checkout-changed" }),
			});
			return false;
		});
		if (readmit && tickets.length) tickets = await readmit(tickets);
		if (!tickets.length) return false;
		// Under load, repeating the same parallel checkout with the same budget
		// can time out again. Give the recovery checkout more time and fewer workers.
		if (remaining() > 0)
			setup = createIntegration(setup.failure.checkoutTimedOut);
	}
	if (setup.failure) {
		if (setup.failure.timedOut) {
			console.log(
				`push: integration worktree setup timed out (${setup.failure.detail}); keeping ${tickets.length} candidate lane(s) queued.`,
			);
			return false;
		}
		for (const ticket of tickets)
			complete(ticket, {
				code: 1,
				message: `Push refused: integration worktree setup failed (${setup.failure.detail}).`,
			});
		return false;
	}
	const integration = setup.path;
	const journal = join(commonDir, `${basename(integration)}.json`);
	try {
		if (remaining() <= 0) return false;
		const remote = trainGit(integration, [
			"remote",
			"get-url",
			"--push",
			"origin",
		]);
		if (remote.status === TIMED_OUT && remaining() <= 0) return false;
		if (!remote.ok)
			throw new Error("could not identify the integration remote");
		const requirePrivateRules = pushesToCanonicalRepo(remote.out);
		/** Applies one lane on HEAD; on failure HEAD is back where it started. */
		const apply = (
			ticket: TrainTicket,
		): { reason: Skip["reason"] | null; head: string } => {
			const laneDeadline = Date.now() + GIT_TIMEOUT_MS;
			const laneBudget = () => Math.min(remaining(), laneDeadline - Date.now());
			const laneGit = (args: string[]) =>
				trainGit(integration, args, laneBudget());
			const start = laneGit(["rev-parse", "HEAD"]);
			if (!start.ok) return { reason: "timeout", head: "" };
			const undo = (reason: Skip["reason"]) => {
				if (reason !== "scan") trainGit(integration, ["cherry-pick", "--quit"]);
				if (!trainGit(integration, ["reset", "--hard", start.out]).ok)
					throw new Error("could not roll back a rejected lane");
				return { reason, head: start.out };
			};
			const commits = laneGit([
				"rev-list",
				"--reverse",
				"--cherry-pick",
				"--right-only",
				`HEAD...${ticket.lane.head}`,
				`^${ticket.lane.base}`,
			]);
			if (!commits.ok)
				return undo(commits.status === TIMED_OUT ? "timeout" : "conflict");
			let parent = start.out;
			for (const commit of commits.out.split("\n").filter(Boolean)) {
				// Shared commits between lanes may already be applied.
				const pick = laneGit(["cherry-pick", "--empty=drop", commit]);
				if (!pick.ok)
					return undo(pick.status === TIMED_OUT ? "timeout" : "conflict");
				const current = laneGit(["rev-parse", "HEAD"]);
				if (!current.ok) return undo("timeout");
				const head = current.out;
				if (head === parent) continue;
				const files = laneGit([
					"diff",
					"--name-only",
					"--no-renames",
					"-z",
					parent,
					head,
				]);
				if (!files.ok)
					return undo(files.status === TIMED_OUT ? "timeout" : "conflict");
				// Scan each intermediate tree before another lane can remove a
				// secret from the final diff. Heavy preflight still runs once.
				const scan = runBounded(
					[
						process.execPath,
						"scripts/oss/secret-scan.ts",
						"--public",
						...(requirePrivateRules ? ["--require-private-rules"] : []),
						"--base",
						parent,
						"--head",
						head,
						"--paths",
						...files.out.split("\0").filter(Boolean),
					],
					laneBudget(),
					{ cwd: integration, env: detachedGitEnv(), encoding: "utf8" },
				);
				if (scan.status !== 0) {
					console.error(scan.stdout, scan.stderr);
					return undo(scan.status === TIMED_OUT ? "timeout" : "scan");
				}
				parent = head;
			}
			return { reason: null, head: parent };
		};
		const attempt = (batch: TrainTicket[]): Attempt => {
			let accepted: Attempt["accepted"] = [];
			let skipped: Skip[] = [];
			const dropped = new Map<TrainTicket, Skip>();
			let verdict: GateVerdict | null | undefined;
			let failure: string | undefined;
			for (let retry = 0; retry <= 2; retry++) {
				const fetch = fetchPushMain(
					integration,
					detachedGitEnv(),
					Math.min(deadline, Date.now() + GIT_TIMEOUT_MS),
				);
				if (fetch.stderr) process.stderr.write(fetch.stderr);
				if (fetch.status === TIMED_OUT)
					return {
						pushed: false,
						accepted: [],
						skipped: [],
						requeue: "git fetch",
					};
				if (fetch.status !== 0) break;
				if (remaining() <= 0)
					return { pushed: false, accepted, skipped, requeue: "queue hold" };
				const base = git(integration, ["rev-parse", "origin/main"]).out;
				if (!base) break;
				const reset = trainGit(integration, ["reset", "--hard", base]);
				if (reset.status === TIMED_OUT)
					return {
						pushed: false,
						accepted: [],
						skipped: [],
						requeue: "git reset",
					};
				if (!reset.ok) break;
				accepted = [];
				skipped = [...dropped.values()];
				const ranges: string[] = [];
				const peers: Record<string, string> = {};
				const laneTimings: CandidateTiming["lanes"] = [];
				const load1 = loadavg()[0] ?? 0;
				for (const ticket of batch) {
					if (dropped.has(ticket)) continue;
					const started = performance.now();
					const applied =
						remaining() > 0
							? apply(ticket)
							: { reason: "timeout" as const, head: "" };
					const { reason } = applied;
					laneTimings.push({
						ticket: basename(ticket.file),
						integrationMs: Math.round(performance.now() - started),
						result: reason ?? "included",
					});
					if (reason) {
						console.log(
							`push: left ${basename(ticket.file)} out of this candidate (${reason}); ${reason === "conflict" ? "it is retried alone afterwards" : reason === "timeout" ? "it keeps its queue place" : "it is refused without another run"}.`,
						);
						const skip = { ticket, reason };
						skipped.push(skip);
						if (reason !== "conflict") dropped.set(ticket, skip);
						continue;
					}
					// A dropped patch has no commit of its own to authorize.
					if (
						ticket !== tickets[0] &&
						ticket.lane.authSocket &&
						applied.head !== (accepted.at(-1)?.sha ?? base)
					)
						peers[applied.head] = basename(ticket.file);
					accepted.push({
						ticket,
						sha: applied.head,
					});
					// Original ranges retain checks hidden by later lanes reverting
					// files. The normal hook also supplies the actual published range.
					ranges.push("--base", ticket.lane.base, "--head", ticket.lane.head);
				}
				if (!accepted.length || remaining() <= 0) {
					retryHooks?.onCandidate?.({
						lanes: laneTimings,
						load1,
						pushMs: 0,
						passed: false,
						gates: [],
					});
					return {
						pushed: false,
						accepted,
						skipped,
						requeue: remaining() <= 0 ? "candidate integration" : undefined,
					};
				}
				const dryRun = batch[0]!.lane.dryRun;
				if (!dryRun) {
					writeFileSync(
						`${journal}.tmp`,
						JSON.stringify({
							head: accepted.at(-1)!.sha,
							accepted,
						}),
					);
					renameSync(`${journal}.tmp`, journal);
				}
				const started = performance.now();
				// The hold limits when a candidate can start. Once started, give
				// its gates their normal per-push budget.
				const push = git(
					integration,
					["push", ...(dryRun ? ["--dry-run"] : []), "origin", "HEAD:main"],
					ranges,
					peers,
					pushLoadBudget(CANDIDATE_TIMEOUT_MS, load1),
				);
				const pushMs = Math.round(performance.now() - started);
				const gates = gateTimings(push.err);
				if (push.status === TIMED_OUT)
					gates.push({ name: "git push", outcome: "timed out", ms: pushMs });
				retryHooks?.onCandidate?.({
					lanes: laneTimings,
					load1,
					pushMs,
					passed: push.ok,
					gates,
				});
				if (push.out) console.log(push.out);
				if (push.err) console.error(push.err);
				// A killed Git may already have sent the ref update. Keep the
				// journal until publication is confirmed or the push is known to
				// have failed; do not re-gate an uncertain update.
				const timedOut = push.status === TIMED_OUT;
				const landed =
					timedOut &&
					!dryRun &&
					fetchPushMain(integration, detachedGitEnv()).status === 0 &&
					git(integration, [
						"merge-base",
						"--is-ancestor",
						accepted.at(-1)!.sha,
						"origin/main",
					]).ok;
				if (push.ok || landed) {
					for (const { ticket } of accepted)
						retryHooks?.onPass(ticket.lane.cwd);
					for (const { ticket, sha } of accepted)
						complete(ticket, {
							code: 0,
							...(dryRun ? {} : { sha }),
							message: dryRun
								? "train dry run passed; nothing pushed"
								: "train pushed to main",
						});
					rmSync(journal, { force: true });
					published ||= !dryRun;
					return { pushed: true, accepted, skipped };
				}
				if (timedOut)
					return {
						pushed: false,
						accepted,
						skipped,
						requeue: "git push",
					};
				rmSync(journal, { force: true });
				failure = `${push.out}\n${push.err}`;
				verdict = pushRejection(failure);
				const authorization = authorizationFailure(push.err);
				const lane = accepted.find(({ sha }) => sha === authorization?.sha);
				if (lane && authorization)
					return {
						pushed: false,
						accepted,
						skipped,
						authorization: { ticket: lane.ticket, ...authorization },
					};
				if (verdict && gateTimedOut(verdict, gates))
					return { pushed: false, accepted, skipped, requeue: verdict.gate };
				if (
					verdict?.kind === "infrastructure" ||
					fetchPushMain(integration, detachedGitEnv()).status !== 0 ||
					git(integration, ["rev-parse", "origin/main"]).out === base
				)
					break;
			}
			return {
				pushed: false,
				accepted,
				skipped,
				verdict,
				failure: failure && `${failure}${fullGateLogs(failure)}`,
			};
		};
		const deferred: Skip[] = [];
		const requeue = (outcome: Attempt, batchSize: number) => {
			if (!outcome.requeue) return false;
			console.log(
				`push: ${outcome.requeue} timed out; keeping ${batchSize - outcome.skipped.length} candidate lane(s) queued.`,
			);
			return true;
		};
		const run = async (batch: TrainTicket[], regate = false) => {
			if (remaining() <= 0) return;
			if (regate && readmit) batch = await readmit(batch);
			if (!batch.length || remaining() <= 0) return;
			const outcome = attempt(batch);
			deferred.push(...outcome.skipped);
			if (outcome.pushed || requeue(outcome, batch.length)) return;
			if (!outcome.accepted.length && !outcome.skipped.length) {
				// Fetch or reset failed before any lane was integrated.
				for (const ticket of batch)
					complete(ticket, { code: 1, message: UNREACHABLE });
				return;
			}
			const rejected = outcome.accepted.map(({ ticket }) => ticket);
			if (!rejected.length) return;
			if (outcome.verdict === null) {
				for (const ticket of rejected)
					complete(ticket, {
						code: 1,
						message: refusalSentence({ reason: "dependencies" }),
					});
				return;
			}
			const verdict = outcome.verdict ?? UNJUDGED;
			if (outcome.authorization) {
				const { ticket, detail, unavailable } = outcome.authorization;
				if (unavailable) {
					console.log(
						`push: left ${basename(ticket.file)} out of this train; Work authorization was unavailable (${detail}), so it keeps its place.`,
					);
				} else {
					complete(ticket, {
						code: 1,
						message: rejectLane(retryHooks, ticket.lane.cwd, {
							kind: "change",
							gate: WORK_AUTHORIZATION_GATE,
							detail,
						}),
					});
				}
				await run(
					rejected.filter((lane) => lane !== ticket),
					true,
				);
				return;
			}
			// A gate that main fails too rejects every part of the candidate
			// alike: splitting would re-run it for nothing, and no lane is charged.
			if (verdict.kind === "main" || verdict.gate === "pre-push gate lock") {
				for (const ticket of rejected)
					complete(ticket, {
						code: 1,
						message: refusalSentence({ reason: "gate", verdict }),
					});
				return;
			}
			if (rejected.length === 1) {
				const lane = rejected[0]!;
				complete(lane, {
					code: 1,
					message:
						outcome.skipped.length === 0
							? rejectLane(retryHooks, lane.lane.cwd, verdict)
							: refusalSentence({ reason: "gate", verdict }),
				});
				return;
			}
			const suspects = outcome.failure
				? suspectLanes(
						rejected.map((lane) => ({
							lane,
							files: trainGit(integration, [
								"diff",
								"--name-only",
								"--no-renames",
								lane.lane.base,
								lane.lane.head,
							])
								.out.split("\n")
								.filter(Boolean),
						})),
						outcome.failure,
					)
				: [];
			if (suspects.length && suspects.length < rejected.length) {
				const rest = rejected.filter((ticket) => !suspects.includes(ticket));
				console.log(
					`push: the failed gate names files of ${suspects.length} of ${rejected.length} lanes; pushing the other ${rest.length} first, then re-gating the ${suspects.length}.`,
				);
				await run(rest, true);
				await run(suspects, true);
				return;
			}
			const parts = splitRejected(rejected);
			console.log(
				`push: candidate of ${rejected.length} lanes rejected; re-gating as ${parts.map((part) => part.length).join(" + ")}.`,
			);
			for (const part of parts) await run(part, true);
		};
		await run(tickets);
		// Conflict outcomes can change on the new main. A failed scan cannot, so
		// do not run the same rejected commits and scan a second time.
		for (const { ticket, reason } of deferred) {
			if (reason === "timeout") continue;
			if (reason !== "conflict") {
				complete(ticket, { code: 1, message: SKIP_MESSAGES[reason] });
				continue;
			}
			if (remaining() <= 0) continue;
			if (readmit && !(await readmit([ticket])).length) continue;
			if (remaining() <= 0) continue;
			const solo = attempt([ticket]);
			if (
				solo.pushed ||
				solo.authorization?.unavailable ||
				requeue(solo, 1) ||
				solo.skipped[0]?.reason === "timeout"
			)
				continue;
			complete(ticket, {
				code: 1,
				message: solo.skipped.length
					? SKIP_MESSAGES[solo.skipped[0]!.reason]
					: !solo.accepted.length
						? SKIP_MESSAGES[reason]
						: solo.verdict === null
							? refusalSentence({ reason: "dependencies" })
							: rejectLane(
									retryHooks,
									ticket.lane.cwd,
									solo.authorization
										? {
												kind: "change",
												gate: WORK_AUTHORIZATION_GATE,
												detail: solo.authorization.detail,
											}
										: (solo.verdict ?? UNJUDGED),
								),
			});
		}
	} finally {
		removeIntegration(integration);
	}
	return published;
}
