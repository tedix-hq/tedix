import { DurableObject } from "cloudflare:workers";
import {
	durableObjectNamespace,
	durableObjectNewUniqueId,
} from "@tedix/worker-kit/durable-objects";
import type { WorkspaceEnv } from "./env";
import type { SandboxRunInput } from "./runtime";
import { createLimitedSandbox, runLoadedSandbox } from "./sandbox";

/** A separate object for each run; it keeps no storage or turn authority. */
export class WorkspaceSandboxRunner extends DurableObject<WorkspaceEnv> {
	run(input: SandboxRunInput) {
		return runLoadedSandbox(this.env.LOADER, input);
	}
}

export function createRunnerSandbox(env: WorkspaceEnv) {
	return createLimitedSandbox((input) => {
		// The first use of a named object waits for a check around the world that
		// nobody else made it. A new ID needs no check.
		const { SANDBOX_RUNNER } = env;
		const runner = durableObjectNamespace(SANDBOX_RUNNER, env).get(
			durableObjectNewUniqueId(SANDBOX_RUNNER, env),
		);
		return runner.run(input);
	});
}
