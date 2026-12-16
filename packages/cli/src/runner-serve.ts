import { RUNNER_STOP_DRAIN_MS } from "./supervise-runners";
import { newerInstalledVersion } from "./update-versions";
import { type RunnerDeps } from "./runner-deps";
import { runServeLifecycle } from "./lane-serve-lifecycle";
import { WorkRunner } from "./work-runner";
/**
 * How long a stopping runner waits for in-flight work. The replacement runner
 * waits on this executor's lock meanwhile, so an unbounded drain froze the
 * lane for a whole model turn (claude-code, 5 Nov 2026: 61 minutes).
 */
export const LANE_STOP_DRAIN_MS = RUNNER_STOP_DRAIN_MS;

export async function serveWork(
	args: string[],
	installedVersion: () =>
		| string
		| undefined
		| Promise<string | undefined> = newerInstalledVersion(),
	deps?: Partial<RunnerDeps>,
): Promise<number> {
	return runServeLifecycle(WorkRunner, args, installedVersion, deps);
}
