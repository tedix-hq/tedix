import {
	getRunnerPolicyResultSchema,
	type OrganizationRunnerPolicy,
	type RunnerPolicyRevision,
} from "@tedix/api-contract/schemas/runner-policy";
import { cliRead } from "./hooks/hook-io";
import type { RunnerDuty } from "./supervise-runners";

export interface RunnerPolicyScope {
	workspace: string;
	organization: string;
}

type InheritedRunnerPolicy = {
	revision: 0;
	policy: OrganizationRunnerPolicy;
	updatedAt?: never;
	updatedBy?: never;
};
export type EffectiveRunnerPolicy =
	| RunnerPolicyRevision
	| InheritedRunnerPolicy;

export function parseRunnerPolicyResult(
	value: unknown,
): EffectiveRunnerPolicy | null {
	const { current, inherited } = getRunnerPolicyResultSchema.parse(value);
	return current ?? (inherited ? { revision: 0, policy: inherited } : null);
}

const scopeKey = ({ workspace, organization }: RunnerPolicyScope) =>
	JSON.stringify([workspace, organization]);

export async function readRunnerPolicy(
	scope: RunnerPolicyScope,
	env: NodeJS.ProcessEnv,
): Promise<EffectiveRunnerPolicy | null> {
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
	return parseRunnerPolicyResult(value);
}

export class RunnerPolicyCache {
	private readonly current = new Map<string, EffectiveRunnerPolicy | null>();

	get(scope: RunnerPolicyScope) {
		return this.current.get(scopeKey(scope));
	}

	async refresh(
		scope: RunnerPolicyScope,
		read: () => Promise<EffectiveRunnerPolicy | null>,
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
	current: EffectiveRunnerPolicy | null | undefined,
) {
	return (
		!current ||
		current.revision === 0 ||
		duty.runnerMenuOverride ||
		current.policy.runners.includes(duty.executor)
	);
}
