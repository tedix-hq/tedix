import { newerInstalledVersion } from "./update-versions";
import { type RunnerDeps } from "./runner-deps";
import { runServeLifecycle } from "./lane-serve-lifecycle";
import { WorkRunner } from "./work-runner";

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
