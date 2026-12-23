import { DurableObject } from "cloudflare:workers";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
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
		const runner = durableObjectStubByName(
			env.SANDBOX_RUNNER,
			env,
			crypto.randomUUID(),
		);
		return runner.run(input);
	});
}
