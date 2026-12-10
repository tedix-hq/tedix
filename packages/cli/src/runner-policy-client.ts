import {
	currentExecutorName,
	mapRunnerExecutorNames,
} from "@tedix/api-contract/utils/legacy-executor-name";
import {
	getRunnerPolicyResultSchema,
	type OrganizationRunnerPolicy,
	type RunnerPolicyRevision,
} from "@tedix/api-contract/schemas/runner-policy";
import { readWorkspaceCredentials } from "./credential-store";
import { cliRead } from "./hooks/hook-io";
import { isMultiOrganizationMcpUrl } from "./oauth-provider";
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
	const result =
		current ?? (inherited ? { revision: 0 as const, policy: inherited } : null);
	if (!result) return null;
	const { routing, runners } = result.policy;
	return {
		...result,
		policy: {
			...result.policy,
			routing: mapRunnerExecutorNames(routing, currentExecutorName),
			runners: mapRunnerExecutorNames(runners, currentExecutorName),
		},
	};
}

const scopeKey = ({ workspace, organization }: RunnerPolicyScope) =>
	JSON.stringify([workspace, organization]);

export function runnerPolicyReadArgs(
	scope: RunnerPolicyScope,
	env: NodeJS.ProcessEnv,
): string[] {
	const stored = readWorkspaceCredentials(scope.workspace, {
		...(env.TEDIX_CONFIG_DIR ? { configDir: env.TEDIX_CONFIG_DIR } : {}),
	});
	const passOrganization =
		Boolean(env.TEDIX_EXTERNAL_AGENT?.trim()) ||
		isMultiOrganizationMcpUrl(stored?.mcpUrl ?? "");
	return [
		"--workspace",
		scope.workspace,
		...(passOrganization && scope.organization
			? ["--organization", scope.organization]
			: []),
		"work",
		"runner-policy-get",
		"--json",
	];
}

export async function readRunnerPolicy(
	scope: RunnerPolicyScope,
	env: NodeJS.ProcessEnv,
): Promise<EffectiveRunnerPolicy | null> {
	const value = await cliRead(
		runnerPolicyReadArgs(scope, env),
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
