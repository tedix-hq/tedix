import { isRecord } from "@tedix/api-contract/utils/is-record";

export type WorkCheckState = "pending" | "running" | "passed" | "failed";

type CheckAttempt = {
	runtimeState: string;
	expiresAt: string | null;
	metadata?: Record<string, unknown> | null;
};

/** Queued, running, waiting or retrying, even past its lease until the expiry sweep settles it. */
export function isActiveAttemptState(
	runtimeState: string | undefined,
): boolean {
	return ["queued", "running", "waiting", "retrying"].includes(
		runtimeState ?? "",
	);
}

/** A run that is queued, running, waiting or retrying and has not expired. */
export function isLiveAttempt(attempt: CheckAttempt | undefined): boolean {
	return Boolean(
		attempt &&
		isActiveAttemptState(attempt.runtimeState) &&
		(attempt.expiresAt === null || Date.parse(attempt.expiresAt) > Date.now()),
	);
}

/**
 * The state of an independent Check from its newest run. Only a recorded
 * pass or fail verdict settles it; a run that ended without one, or could not
 * judge, leaves the Check pending.
 */
export function workCheckState(
	attempts: readonly CheckAttempt[],
): WorkCheckState {
	const latest = attempts[0];
	if (isLiveAttempt(latest)) return "running";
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
