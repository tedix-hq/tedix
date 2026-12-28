import { computer } from "./computer";
import type { PanelState } from "./api";
import type { Status } from "./status";

export type RunnerState = PanelState["app"]["runnerState"];

/** How long a started runner may take for its first task check. */
export const RUNNER_STARTUP_GRACE_MS = 60_000;

/**
 * Whether this runner's current process has shown it works: the health file
 * is its own, and its online report or a completed task check came after it
 * started. Evidence from a process it replaced never counts.
 */
function currentRunnerReady(runner: Status["runners"][number]): boolean {
	const { startedAt } = runner;
	if (!runner.running || startedAt === undefined) return false;
	if (runner.pid !== undefined && runner.healthPid !== runner.pid) return false;
	return (
		(runner.online === true &&
			runner.healthObservedAt !== undefined &&
			runner.healthObservedAt >= startedAt) ||
		(runner.lastSuccessfulAdmissionPassAt !== undefined &&
			runner.lastSuccessfulAdmissionPassAt >= startedAt)
	);
}

/**
 * Whether This Mac's runners are ready, from the supervisor process and each
 * runner's own health: a spawned process is not ready until its runner is
 * online or has completed a task check since it started.
 */
export function runnerReadiness({
	runners,
	paused,
	starting,
	running,
	retrying,
	supervisorStartedAt,
	supervisorProblem,
	lastFailure,
	now,
}: {
	runners: Status["runners"];
	paused: boolean;
	/** The app is about to start the supervisor, or to replace it. */
	starting: boolean;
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
	if (starting) return { state: "starting" };
	if (retrying) return { state: "retrying", problem: supervisorProblem };
	// Nobody has turned an agent on here, so nothing is meant to run.
	if (!running && !supervisorProblem && !runners.some((r) => r.enabled))
		return { state: "ready" };
	if (!running)
		return {
			state: "attention",
			problem:
				supervisorProblem ?? `Tedix isn’t receiving work on this ${computer}.`,
		};
	const pending = runners.filter(
		(runner) => runner.enabled && !currentRunnerReady(runner),
	);
	if (!pending.length) return { state: "ready" };
	const failing = pending.find((runner) => runner.problem);
	if (failing) return { state: "attention", problem: failing.problem };
	const previous =
		pending.find((runner) => runner.previousProblem)?.previousProblem ??
		lastFailure;
	const late = pending.some(
		(runner) =>
			now - Math.max(runner.startedAt ?? 0, supervisorStartedAt) >=
			RUNNER_STARTUP_GRACE_MS,
	);
	if (late)
		return {
			state: "attention",
			problem:
				previous ??
				`An app on this ${computer} hasn’t checked for work yet. Details are in ~/.tedix/supervisor.log.`,
		};
	return {
		state: "starting",
		problem: previous && `Starting again after: ${previous}`,
	};
}
