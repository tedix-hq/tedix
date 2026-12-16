import type { PanelState } from "./api";
import type { Status } from "./status";

export type RunnerState = PanelState["app"]["runnerState"];

/** How long a started runner may take for its first task check. */
export const RUNNER_STARTUP_GRACE_MS = 60_000;

/**
 * Whether This Mac's runners are ready, from the supervisor process and each
 * runner's own health: a spawned process is not ready until its runner is
 * online or has completed a task check since it started.
 */
export function runnerReadiness({
	runners,
	paused,
	running,
	retrying,
	supervisorStartedAt,
	supervisorProblem,
	lastFailure,
	now,
}: {
	runners: Status["runners"];
	paused: boolean;
	running: boolean;
	retrying: boolean;
	supervisorStartedAt: number;
	/** Why the supervisor is not running. */
	supervisorProblem?: string;
	/** Why the supervisor last ended on its own, kept while it starts again. */
	lastFailure?: string;
	now: number;
}): { state: RunnerState; problem?: string } {
	if (paused) return { state: "paused" };
	if (retrying) return { state: "retrying", problem: supervisorProblem };
	if (!running)
		return {
			state: "attention",
			problem: supervisorProblem ?? "Tedix is not running this Mac’s runners.",
		};
	const pending = runners.filter(
		(runner) =>
			runner.enabled &&
			(!runner.running ||
				(!runner.online &&
					(runner.lastSuccessfulAdmissionPassAt === undefined ||
						runner.lastSuccessfulAdmissionPassAt < (runner.startedAt ?? 0)))),
	);
	if (!pending.length) return { state: "ready" };
	const failing = pending.find((runner) => runner.problem);
	if (failing) return { state: "attention", problem: failing.problem };
	const late = pending.some(
		(runner) =>
			now - Math.max(runner.startedAt ?? 0, supervisorStartedAt) >=
			RUNNER_STARTUP_GRACE_MS,
	);
	if (late)
		return {
			state: "attention",
			problem:
				lastFailure ??
				"A runner has not completed its first task check. Its log is in ~/.tedix/supervisor.log.",
		};
	return {
		state: "starting",
		problem: lastFailure && `Starting again after: ${lastFailure}`,
	};
}
