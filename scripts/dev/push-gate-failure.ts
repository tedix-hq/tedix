/**
 * What a failed pre-push run means for the change being pushed.
 *
 * Failures are classified by the gate runner and retained as diagnostics:
 *
 * - "change": the gate ran and rejected this change. Blocks.
 * - "infrastructure": the gate was killed, or every failure in it was a test
 *   runner timeout or the machine running out of something. Blocks.
 * - "main": the same gate fails on the push base without this change. Blocks,
 *   never counted.
 *
 * Anything unrecognized is "change". Nothing here lets a push through.
 */

export type GateFailureKind = "change" | "infrastructure" | "main";
export type GateVerdict = {
	kind: GateFailureKind;
	gate: string;
	timedOut?: true;
	/** The gate's own one-line reason, when it printed one the queue can read. */
	detail?: string;
};

/** The pre-push gate that checks each commit against a live Work Attempt. */
export const WORK_AUTHORIZATION_GATE = "Work authorization";
const AUTHORIZATION_FAILURE =
	/^pre-push: (?:authorization (failed|unavailable) for ([a-f0-9]{40}): |Work authorization refused: )(.+)$/m;

/**
 * The Work authorization gate's refusal in push output: the denied commit
 * (when a train named one) and the reason, trimmed to one line.
 */
export function authorizationFailure(
	output: string,
): { sha?: string; detail: string; unavailable?: true } | null {
	const match = output.match(AUTHORIZATION_FAILURE);
	if (!match) return null;
	const detail = match[3]!
		.replace(/^Error: /, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 400);
	return {
		...(match[2] ? { sha: match[2] } : {}),
		...(match[1] === "unavailable" ? { unavailable: true } : {}),
		detail,
	};
}

const VERDICT_PREFIX = "pre-push-verdict: ";

/** One failed test or suite as vitest (`FAIL`) and bun test (`(fail)`) print it. */
const FAILED_TEST = /^\s*(?:FAIL\s|\(fail\)\s)/gm;
/** The line each runner prints once per timed-out test or hook. */
const TIMED_OUT =
	/^\s*(?:(?:(?:Test|Hook)Timeout)?Error: (?:Test|Hook) timed out in \d+ ?ms|\^ this test timed out after \d+ ?ms)/gm;
/**
 * A rejection no timeout explains, whatever else the output holds. A change
 * that makes a test hang reads as a timeout; it still blocks, and the
 * failed push ends the attempt.
 */
const REJECTED =
	/AssertionError|\berror TS\d+|^error: expect\(|Unhandled (?:Rejection|Error)|Snapshot .* mismatched/m;
const MACHINE_EXHAUSTED =
	/JavaScript heap out of memory|\bENOSPC\b|\bENOMEM\b|\bEMFILE\b|\bENFILE\b|Cannot allocate memory|too many open files/i;

export function gateReportedTimeout(output: string): boolean {
	if (REJECTED.test(output)) return false;
	const failed = output.match(FAILED_TEST)?.length ?? 0;
	const timedOut = output.match(TIMED_OUT)?.length ?? 0;
	return timedOut > 0 && failed <= timedOut;
}

/**
 * Why a gate that exited non-zero failed. A timeout only excuses the gate when
 * every failed test in it timed out: one assertion beside a timeout is still
 * the change's failure.
 */
export function gateFailureKind(run: {
	output: string;
	/** The signal that ended the gate process, when one did. */
	signal?: string | null;
	/** The gate process could not be started or collected. */
	spawnFailed?: boolean;
}): "change" | "infrastructure" {
	if (run.signal || run.spawnFailed) return "infrastructure";
	if (REJECTED.test(run.output)) return "change";
	if (gateReportedTimeout(run.output)) return "infrastructure";
	if (!run.output.match(FAILED_TEST) && MACHINE_EXHAUSTED.test(run.output))
		return "infrastructure";
	return "change";
}

/**
 * One verdict for the whole run. A failure of the change outranks the others
 * (it has to be fixed whatever main does); a red main outranks a timeout (a
 * retry cannot pass until main is fixed).
 */
export function overallVerdict(failures: GateVerdict[]): GateVerdict | null {
	for (const kind of ["change", "main", "infrastructure"] as const) {
		const found = failures.filter((failure) => failure.kind === kind).at(-1);
		if (found) return found;
	}
	return null;
}

export function formatVerdict(verdict: GateVerdict): string {
	return `${VERDICT_PREFIX}${JSON.stringify(verdict)}`;
}

/** The verdict line of the gate runner, or null when the output has none. */
export function parseVerdict(output: string): GateVerdict | null {
	for (const line of output.split("\n").reverse()) {
		const at = line.indexOf(VERDICT_PREFIX);
		if (at < 0) continue;
		try {
			const verdict = JSON.parse(line.slice(at + VERDICT_PREFIX.length));
			if (
				typeof verdict?.gate === "string" &&
				["change", "infrastructure", "main"].includes(verdict.kind)
			)
				return {
					kind: verdict.kind,
					gate: verdict.gate,
					...(verdict.kind === "infrastructure" && verdict.timedOut === true
						? { timedOut: true }
						: {}),
				};
		} catch {
			// A torn line is no verdict; the caller falls back to "change".
		}
		return null;
	}
	return null;
}

/** Null means preflight could not load; no gate result exists to charge. */
export function failedPushGate(output: string): string | null {
	const names = [...output.matchAll(/^✗\s+(.+?)(?:\s+\([^\n]*\))?$/gm)].map(
		(match) => match[1]!.trim(),
	);
	if (
		names.length === 0 &&
		!/pre-push: .*(?:\(\d+\/\d+\)|: (?:passed|failed)|gates? (?:passed|failed))/.test(
			output,
		) &&
		/(?:^error: Cannot find (?:package|module)|\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b)/m.test(
			output,
		)
	)
		return null;
	return names.at(-1) ?? UNNAMED_GATE;
}

/** The hook or the remote said no without naming a gate. */
export const UNNAMED_GATE = "pre-push gates";

/**
 * What a rejected `git push` means: the gate runner's verdict when it gave
 * one, otherwise a failure of the change (an older checkout's hook, a hook
 * script outside the gate runner, or the remote). Null: preflight never loaded.
 */
export function pushRejection(output: string): GateVerdict | null {
	const verdict = parseVerdict(output);
	if (verdict && verdict.kind !== "infrastructure") return verdict;
	// The hook can refuse authorization without a gate timing or verdict.
	const denied = authorizationFailure(output);
	if (!verdict && denied)
		return {
			kind: "change",
			gate: WORK_AUTHORIZATION_GATE,
			detail: denied.detail,
		};
	// A candidate may run an older hook, or the hook may be interrupted after
	// reporting the timeout but before writing its verdict.
	const timeout = [
		...output.matchAll(/^pre-push: (.+?)(?::)? timed out(?: in \S+)?\r?$/gm),
	].at(-1)?.[1];
	if (timeout && (!verdict || verdict.gate === timeout))
		return { kind: "infrastructure", gate: timeout, timedOut: true };
	if (verdict) return verdict;
	const gate = failedPushGate(output);
	return gate === null ? null : { kind: "change", gate };
}

export type PushRefusal =
	| { reason: "gate"; verdict: GateVerdict }
	| { reason: "dependencies" }
	| { reason: "fetch" }
	| { reason: "conflict" }
	| { reason: "replaced-history" }
	| { reason: "expected-main" }
	| { reason: "checkout-changed" }
	| { reason: "main-moving" }
	| { reason: "secret-scan" }
	| { reason: "withdrawn" }
	| { reason: "run-ended" };

/** Reasons that mean the lane's Attempt or credential ended before its turn in the queue. */
const ENDED_ATTEMPT =
	/credential expired|no current Attempt|requires a live matching Work Attempt|expired during authorization|run has ended|not been renewed/;
const BAD_TRAILERS = /trailer/;

/**
 * Work authorization's refusal with its own reason and the one fix that
 * reason needs. Most refusals came from lanes that ended their turn while
 * their push still waited in the queue: the dispatcher then settles the
 * Attempt and stops renewing the lane credential.
 */
function authorizationRefusal(detail: string | undefined): string {
	const why = detail
		? `Work authorization denied this change (${detail.replace(/[.;]+$/, "")})`
		: "Work authorization denied this change";
	if (detail && ENDED_ATTEMPT.test(detail))
		return `Push refused: ${why}, because this Work's Attempt or its lane credential was no longer live when the queue reached the change, which happens when the session ends while bun run push is still queued; from a session that holds a live Attempt for this Work, run bun run push again and keep the turn open until it prints "pushed to main" or a refusal.`;
	if (detail && BAD_TRAILERS.test(detail))
		return `Push refused: ${why}; end every commit with one trailer paragraph holding exactly one Work-Item and the Agent-Session of the session that holds this Work's Attempt, then run bun run push again.`;
	return `Push refused: ${why}; fix what it reports, then run bun run push again.`;
}

/**
 * The one sentence every refused push ends with, written so a runner can copy
 * it onto its Work Item unchanged: what stopped the push and what to do next.
 */
export function refusalSentence(refusal: PushRefusal): string {
	switch (refusal.reason) {
		case "gate": {
			const gate = `the pre-push gate "${refusal.verdict.gate}"`;
			if (refusal.verdict.kind === "main")
				return `Push refused: origin/main itself fails ${gate}, so this change is not the cause and is not charged; wait for main to be fixed, then run bun run push again.`;
			if (refusal.verdict.kind === "infrastructure")
				return `Push refused: ${gate} timed out or hit a machine error instead of failing an assertion, so the change is not blamed; run bun run push again.`;
			if (refusal.verdict.gate === WORK_AUTHORIZATION_GATE)
				return authorizationRefusal(refusal.verdict.detail);
			if (refusal.verdict.gate === UNNAMED_GATE)
				return "Push refused: the pre-push hook or the remote rejected this change without naming a gate; fix what the output above reports, then run bun run push again.";
			return `Push refused: ${gate} failed on this change; fix what it reports, then run bun run push again.`;
		}
		case "dependencies":
			return "Push refused: the pre-push checks could not load their dependencies; run bun install --frozen-lockfile, then bun run push again.";
		case "fetch":
			return "Push refused: origin/main could not be fetched or checked out; check the network, then run bun run push again.";
		case "conflict":
			return "Push refused: this change conflicts with origin/main or with a change published just before it; rebase onto origin/main, resolve the conflict, then run bun run push again.";
		case "replaced-history":
			return "Push refused: this checkout shares no history with origin/main, whose history was replaced; never rebase or merge it, make a fresh checkout of origin/main and re-apply only your own change there.";
		case "expected-main":
			return "Push refused: main is no longer at the commit this conditional push expected; nothing was checked or pushed.";
		case "checkout-changed":
			return "Push refused: this checkout changed while waiting; run bun run push from the commit you want to publish.";
		case "main-moving":
			return "Push refused: main moved every time this change was checked; run bun run push again.";
		case "secret-scan":
			return "Push refused: the secret scan rejected a commit in this change; remove the value from the commit, then run bun run push again.";
		case "run-ended":
			return "Push refused: this lane's run has ended, so its credential can no longer authorize the push and it left the queue before joining a train; from a session that holds a live Attempt for this Work, run bun run push again.";
		case "withdrawn":
			return "Push refused: the dispatcher stopped this run, so its Attempt can no longer authorize the push and it left the queue; from a session that holds a live Attempt for this Work, run bun run push again.";
	}
}
