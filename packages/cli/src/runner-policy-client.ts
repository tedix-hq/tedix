import {
	getRunnerPolicyResultSchema,
	type ModelUpgrade,
	type OrganizationRunnerPolicy,
	type RunnerPolicyRevision,
} from "@tedix/api-contract/schemas/runner-policy";
import { ResolvedRoutingModeSchema } from "@tedix/api-contract/schemas/routing-mode";
import { RoutingProfileStateSchema } from "@tedix/api-contract/schemas/routing-profile";
import { readWorkspaceCredentials } from "./credential-store";
import {
	cliRead,
	type ReadJson,
	type ReadOptions,
} from "./hooks/cli-json-read";
import { isMultiOrganizationMcpUrl } from "./oauth-scope-selection";
import { parseServerResponse } from "./server-response";
import { migrateHostedCredits } from "./scheduler-startup-credits";
import type { RunnerDuty } from "./supervise-runner-schema";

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
export type EffectiveRunnerPolicy = (
	| RunnerPolicyRevision
	| InheritedRunnerPolicy
) & { modelUpgrades?: ModelUpgrade[] };

export function parseRunnerPolicyResult(
	value: unknown,
): EffectiveRunnerPolicy | null {
	const { current, inherited, modelUpgrades } =
		getRunnerPolicyResultSchema.parse(value);
	const revision =
		current ?? (inherited ? { revision: 0 as const, policy: inherited } : null);
	if (revision)
		revision.policy.routing = migrateHostedCredits(revision.policy.routing);
	return revision && modelUpgrades ? { ...revision, modelUpgrades } : revision;
}

const scopeKey = ({ workspace, organization }: RunnerPolicyScope) =>
	JSON.stringify([workspace, organization]);

function organizationReadArgs(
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
	];
}

export function runnerPolicyReadArgs(
	scope: RunnerPolicyScope,
	env: NodeJS.ProcessEnv,
): string[] {
	return [
		...organizationReadArgs(scope, env),
		"work",
		"runner-policy-get",
		"--input",
		JSON.stringify({ includeTemporaryPaceLead: true, includeLimits: true }),
		"--json",
	];
}

export async function readOrganizationRoutingProfile(
	scope: RunnerPolicyScope,
	env: NodeJS.ProcessEnv,
	read: ReadJson = cliRead,
) {
	const profile = await read(
		[
			...organizationReadArgs(scope, env),
			"code",
			`async () => {
				const [mode, profile] = await Promise.all([
					tedis.resolve_routing_mode({}),
					tedis.get_routing_profile({scope: "organization", _fields: ["effective"]}),
				]);
				return {mode, profile};
			}`,
			"--json",
		],
		10_000,
		undefined,
		{ env, includeErrorMessage: true },
	);
	return {
		...parseServerResponse(
			ResolvedRoutingModeSchema,
			profile.mode,
			"The organization routing mode",
		),
		...parseServerResponse(
			RoutingProfileStateSchema.pick({ effective: true }),
			profile.profile,
			"The organization routing profile",
		).effective,
	};
}

export async function readRunnerPolicy(
	scope: RunnerPolicyScope,
	env: NodeJS.ProcessEnv,
	options: Pick<ReadOptions, "cwd" | "signal"> & { timeoutMs?: number } = {},
): Promise<EffectiveRunnerPolicy | null> {
	const { timeoutMs = 10_000, ...readOptions } = options;
	const value = await cliRead(
		runnerPolicyReadArgs(scope, env),
		timeoutMs,
		undefined,
		{ ...readOptions, env, includeErrorMessage: true },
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
