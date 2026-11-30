import {
	getRunnerPolicyResultSchema,
	type RunnerPolicyRevision,
} from "@tedix/api-contract/schemas/runner-policy";
import { cliRead } from "./hooks/hook-io";
import type { RunnerDuty } from "./supervise-runners";

export interface RunnerPolicyScope {
	workspace: string;
	organization: string;
}

const scopeKey = ({ workspace, organization }: RunnerPolicyScope) =>
	JSON.stringify([workspace, organization]);

export async function readRunnerPolicy(
	scope: RunnerPolicyScope,
	env: NodeJS.ProcessEnv,
): Promise<RunnerPolicyRevision | null> {
	const value = await cliRead(
		[
			"--workspace",
			scope.workspace,
			"--organization",
			scope.organization,
			"work",
			"runner-policy-get",
			"--json",
		],
		10_000,
		undefined,
		{ env, includeErrorMessage: true },
	);
	return getRunnerPolicyResultSchema.parse(value).current;
}

export class RunnerPolicyCache {
	private readonly current = new Map<string, RunnerPolicyRevision | null>();

	get(scope: RunnerPolicyScope) {
		return this.current.get(scopeKey(scope));
	}

	async refresh(
		scope: RunnerPolicyScope,
		read: () => Promise<RunnerPolicyRevision | null>,
	) {
		const current = await read();
		const key = scopeKey(scope);
		const previous = this.current.get(key);
		if (previous && (!current || current.revision < previous.revision))
			return previous;
		this.current.set(key, current);
		return current;
	}
}

/** Organization policy can narrow the menu of enrolled, locally enabled duties. */
export function runnerOnMenu(
	duty: RunnerDuty,
	current: RunnerPolicyRevision | null | undefined,
) {
	return (
		!current ||
		duty.runnerMenuOverride ||
		current.policy.runners.includes(duty.executor)
	);
}
