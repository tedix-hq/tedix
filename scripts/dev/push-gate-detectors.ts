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

/** One failed test or suite as vitest (`FAIL`) and bun test (`(fail)`) print it. */
const FAILED_TEST = /^\s*(?:FAIL\s|\(fail\)\s)/gm;
/** The line each runner prints once per timed-out test or hook. */
const TIMED_OUT =
	/^\s*(?:(?:(?:Test|Hook)Timeout)?Error: (?:Test|Hook) timed out in \d+ ?ms|\^ this test timed out after \d+ ?ms)/gm;
/** A rejection that still counts against the change alongside a machine error. */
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

export function gateReportedMachineExhaustion(output: string): boolean {
	return (
		MACHINE_EXHAUSTED.test(output) &&
		!REJECTED.test(output) &&
		!output.match(FAILED_TEST)
	);
}
