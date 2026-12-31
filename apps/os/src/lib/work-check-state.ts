import { isRecord } from "@tedix/api-contract/utils/is-record";

export type WorkCheckState = "pending" | "running" | "passed" | "failed";

type CheckAttempt = {
	runtimeState: string;
	expiresAt: string | null;
	metadata?: Record<string, unknown> | null;
};

export function isAttemptInProgress(runtimeState: string): boolean {
	return ["queued", "running", "waiting", "retrying"].includes(runtimeState);
}

/** A run that is queued, running, waiting or retrying and has not expired. */
export function isLiveAttempt(attempt: CheckAttempt | undefined): boolean {
	return Boolean(
		attempt &&
		isAttemptInProgress(attempt.runtimeState) &&
		(attempt.expiresAt === null || Date.parse(attempt.expiresAt) > Date.now()),
	);
}

/**
 * The state of an independent Check from its newest run. A run's pass or fail
 * verdict is final only once Tedix completes the Check with it. A Check that is
 * still open stays pending, for example while its deploy proof is missing.
 */
export function workCheckState(
	disposition: string,
	attempts: readonly CheckAttempt[],
): WorkCheckState {
	const latest = attempts[0];
	if (isLiveAttempt(latest)) return "running";
	if (disposition !== "completed") return "pending";
	const lane = latest?.metadata?.laneResult;
	if (isRecord(lane) && lane.outcome === "review_verdict") {
		if (lane.verdict === "pass") return "passed";
		if (lane.verdict === "fail") return "failed";
	}
	return "pending";
}

export const WORK_CHECK_STATE_LABEL: Record<WorkCheckState, string> = {
	pending: "Pending",
	running: "Running",
	passed: "Passed",
	failed: "Failed",
};
