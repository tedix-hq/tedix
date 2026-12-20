import {
	configuredExecutor,
	executionSettings,
	parseT3Model,
} from "@tedix/api-contract/schemas/runner-routing";
import type { RoutingRouteRef } from "@tedix/api-contract/schemas/routing-profile";
import { ROUTING_MODE_LABELS } from "@tedix/api-contract/utils/routing-mode";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { agentTraits } from "./agent-traits";
import { loadT3 } from "./t3";
import { probeExecutorVersion, probeTediLane } from "./lane-executor-probe";
import { readRunnerDuties } from "./supervise-runner-records";
import {
	readOrganizationRoutingProfile,
	readRunnerPolicy,
	type EffectiveRunnerPolicy,
} from "./runner-policy-client";
import { stripControlChars } from "./terminal";
import { resolveStoredCliTarget } from "./organization-target";
import { machineAdmission } from "./scheduler-admission";
import {
	describeRoutingPolicy,
	executorName,
	policyExecutors,
	readRoutingPolicy,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import { defaultRoutingPolicy } from "./lane-routing-defaults";
import type { BudgetSnapshot, ExecutorBudgets } from "./scheduler-budget";
import { describeUsage, nearUsageLimit } from "./scheduler-usage";

/**
 * Each tool's availability as this Mac's runners last saw it, from the
 * back-off they record for native setup failures and usage limits.
 */
export function toolAvailability(
	env: NodeJS.ProcessEnv = process.env,
	now = Date.now(),
	directory?: { root: string; single: boolean },
	policy: RoutingPolicy = defaultRoutingPolicy,
) {
	const root =
		directory?.root ??
		join(env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"), "dispatchers");
	const until: Partial<Record<LocalExecutor, number>> = {};
	const snapshots: Partial<Record<LocalExecutor, BudgetSnapshot>> = {};
	const blocked: Partial<Record<LocalExecutor, BudgetSnapshot>> = {};
	let names: string[] = [];
	try {
		names = directory?.single ? [""] : readdirSync(root);
	} catch {}
	for (const name of names) {
		try {
			const budgets = JSON.parse(
				readFileSync(join(root, name, "budgets.state"), "utf8"),
			) as ExecutorBudgets;
			for (const executor of policyExecutors(policy)) {
				const snapshot = budgets[executor];
				const end = snapshot?.backoffUntil ?? 0;
				if (end > now && end > (until[executor] ?? 0)) {
					until[executor] = end;
					blocked[executor] = snapshot;
				}
				if (
					snapshot &&
					(snapshot.observedAt ?? 0) > (snapshots[executor]?.observedAt ?? -1)
				)
					snapshots[executor] = snapshot;
			}
		} catch {}
	}
	return policyExecutors(policy).map((executor) => {
		const end = until[executor];
		const usage = describeUsage(snapshots[executor]);
		const eta = end ? new Date(end).toISOString() : null;
		return {
			executor,
			available: !end,
			until: eta,
			description: end
				? `${executorName(executor, policy)}: ${blocked[executor]?.backoffKind === "preparation" ? "could not start a task, trying again at" : blocked[executor]?.backoffKind === "auth" ? "provider sign-in needed, retrying at" : "out of credits or at its usage limit, back at"} ${eta}`
				: `${executorName(executor, policy)}: available`,
			usage: usage || undefined,
			nearLimit: nearUsageLimit(snapshots[executor]),
		};
	});
}

/** Resolve the user's explicit routing file selection. */
export function routingConfigPath(
	args: string[],
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const at = args.findIndex(
		(arg) => arg === "--placement-config" || arg === "--routing-config",
	);
	if (at >= 0 && args[at + 1]) return resolve(args[at + 1]!);
	if (env.TEDIX_LANE_ROUTING_CONFIG)
		return resolve(env.TEDIX_LANE_ROUTING_CONFIG);
	return undefined;
}

function routingProfileRouteName(route: RoutingRouteRef | null): string {
	return route
		? stripControlChars(
				[route.tool, route.model ?? "any model", route.effort ?? "any effort"]
					.join(" · ")
					.replace(/\s+/g, " "),
			)
		: "None (first offered route)";
}

export async function showSchedulerPlacement(
	args: string[],
	options: { json?: boolean; workspace?: string; organization?: string } = {},
): Promise<number> {
	const env = process.env;
	const machine = machineAdmission().status();
	const path = routingConfigPath(args, env);
	let scope: ReturnType<typeof resolveStoredCliTarget> | undefined;
	let policyError: string | undefined;
	try {
		scope = resolveStoredCliTarget(options);
	} catch (error) {
		if (options.organization || env.TEDIX_ORGANIZATION)
			policyError = String(error);
	}
	let current: EffectiveRunnerPolicy | null = null;
	let organizationRoutingProfile: Awaited<
		ReturnType<typeof readOrganizationRoutingProfile>
	> | null = null;
	let routingProfileError: string | undefined;
	if (scope) {
		const [runnerPolicy, profile] = await Promise.allSettled([
			readRunnerPolicy(scope, env),
			readOrganizationRoutingProfile(scope, env),
		]);
		if (runnerPolicy.status === "fulfilled") current = runnerPolicy.value;
		else policyError = String(runnerPolicy.reason);
		if (profile.status === "fulfilled")
			organizationRoutingProfile = profile.value;
		else routingProfileError = String(profile.reason);
	}
	const exitCode = policyError || routingProfileError ? 1 : 0;
	const saved = current?.revision ? current : null;
	const remote = saved ?? (path ? null : current);
	const routingSource = remote
		? saved
			? "organization"
			: "inherited"
		: path
			? "local-file"
			: policyError
				? "unavailable"
				: "defaults";
	const file = path ? readRoutingPolicy(path) : undefined;
	const policy = remote
		? {
				...remote.policy.routing,
				executorDefinitions: file?.executorDefinitions,
				budgetFiles: file?.budgetFiles ?? {},
			}
		: file || readRoutingPolicy(undefined);
	const duties = scope
		? readRunnerDuties(env).filter(
				(duty) =>
					duty.enabled &&
					duty.organization === scope.organization &&
					duty.workspace === scope.workspace,
			)
		: [];
	const menuOverrides = duties
		.filter((duty) => duty.runnerMenuOverride)
		.map((duty) => duty.executor);
	const routingOverrides = duties.flatMap((duty) =>
		duty.routingConfig
			? [{ executor: duty.executor, path: duty.routingConfig }]
			: [],
	);
	const description = describeRoutingPolicy(policy);
	const settings = policy.rules.flatMap((rule) =>
		rule.routes
			.filter((route) => !agentTraits(route.executor).remoteTurn)
			.map((route) => ({
				rule: rule.name,
				executor: route.executor,
				model: route.model,
				...(configuredExecutor(policy, route.executor)
					? { effort: route.effort }
					: executionSettings(route.executor, route)),
				...(agentTraits(route.executor).hostedMultiProvider && {
					effort:
						route.options?.reasoningEffort ??
						route.options?.effort ??
						route.effort,
				}),
			})),
	);
	const tools = await Promise.all(
		toolAvailability(env, Date.now(), undefined, policy).map(async (tool) => {
			const definition = configuredExecutor(policy, tool.executor);
			const { probeKind } = agentTraits(tool.executor);
			if (definition && tool.available) {
				const probe = await probeExecutorVersion(definition.command[0]);
				if (!probe.available)
					return {
						...tool,
						available: false,
						description: `${definition.name}: ${probe.reason}`,
					};
			}
			if (probeKind === "hosted") {
				try {
					const { environmentId, providers } = await (await loadT3()).probe();
					const selections = new Map(
						policy.rules.flatMap((rule) =>
							rule.routes
								.filter(
									(route) => agentTraits(route.executor).hostedMultiProvider,
								)
								.map(
									(route) => [route.model!, parseT3Model(route.model)] as const,
								),
						),
					);
					const usage = selections.size
						? [...selections]
								.map(([model, selection]) => {
									const provider = providers.find(
										(row) => row.id === selection.provider,
									);
									const left = provider?.headroom(
										selection.model,
										Date.now(),
										policy.signalMaxAgeMs,
									);
									return `${model}: ${left === undefined ? "headroom unknown" : `${left}% remaining`}`;
								})
								.join("; ")
						: "No T3 routes are configured.";
					return {
						...tool,
						usage,
						environmentId,
						description: "T3: local server reachable",
					};
				} catch (error) {
					return { ...tool, available: false, description: String(error) };
				}
			}
			if (probeKind !== "remote-workspace") return tool;
			let slug = policy.tedi;
			if (!slug) {
				try {
					slug = readRunnerDuties(env).find(
						(duty) =>
							duty.enabled &&
							duty.tedi &&
							(!scope ||
								(duty.workspace === scope.workspace &&
									duty.organization === scope.organization)),
					)?.tedi;
				} catch {}
			}
			const status = probeTediLane(slug, env, scope);
			return {
				...tool,
				available: tool.available && status.available,
				description: `${status.available ? tool.description : `Tedi: unavailable — ${status.reason}`}. Runs Work through a cloud tedi using this Mac's machine tools.`,
			};
		}),
	);
	if (options.json || args.includes("--json")) {
		console.log(
			JSON.stringify({
				machineAdmission: machine,
				path: path ?? null,
				routingSource,
				revision: remote?.revision ?? null,
				updatedBy: saved?.updatedBy ?? null,
				updatedAt: saved?.updatedAt ?? null,
				runnerMenu: saved?.policy.runners ?? null,
				runnerMenuOverrides: menuOverrides,
				routingOverrides,
				policyError,
				organizationRoutingProfile,
				routingProfileError,
				policy,
				description,
				settings,
				tools,
			}),
		);
		return exitCode;
	}
	console.log(
		`Machine runs: ${machine.count}/${machine.cap}; ${machine.holdReason ?? "admissions open"}`,
	);
	if (saved) {
		console.log(`Routing from organization revision ${saved.revision}`);
		if (path)
			console.log(`Machine executor definitions and budget files: ${path}`);
	} else if (path) console.log(`Routing machine override: ${path}`);
	else if (current) console.log("Routing from the inherited platform default");
	else if (!policyError) console.log("Routing from defaults");
	if (saved) {
		console.log(
			`Organization revision ${saved.revision}, saved by ${saved.updatedBy} at ${saved.updatedAt}`,
		);
		console.log(
			`Organization runner menu: ${saved.policy.runners.join(", ") || "empty"}`,
		);
	}
	for (const override of routingOverrides)
		console.log(
			`${override.executor} routing machine override: ${override.path}`,
		);
	if (menuOverrides.length)
		console.log(`Runner menu machine overrides: ${menuOverrides.join(", ")}`);
	if (policyError)
		console.error(`Could not read organization runner policy: ${policyError}`);
	if (routingProfileError)
		console.error(
			`Could not read organization routing profile: ${routingProfileError}`,
		);
	if (organizationRoutingProfile) {
		const { mode, source, economySuccessFloor, defaultRoute, routes } =
			organizationRoutingProfile;
		console.log("\nOrganization routing profile");
		console.log(
			`- Routing mode: ${ROUTING_MODE_LABELS[mode]}${source === "default" ? " (default)" : ""}`,
		);
		if (mode === "economy")
			console.log(
				`- Lowest success rate: ${Math.round(economySuccessFloor * 100)}%`,
			);
		console.log(`- Default route: ${routingProfileRouteName(defaultRoute)}`);
		for (const route of routes)
			console.log(
				`- ${routingProfileRouteName(route)}: ${route.enabled ? "on" : "off"}`,
			);
		console.log();
	}
	for (const line of description) console.log(`- ${line}`);
	console.log("\nExecution settings:");
	for (const route of settings)
		console.log(
			`- ${route.rule} / ${executorName(route.executor, policy)}${route.model ? ` (${route.model})` : ""}: effort ${route.effort ?? "model-default"}${route.permission ? `; permissions ${JSON.stringify(route.permission)}` : ""}${route.effectivePermission ? `; harness settings ${JSON.stringify(route.effectivePermission)}` : ""}${route.permissionLimits ? `; ${route.permissionLimits}` : ""}`,
		);
	console.log("\nRight now:");
	for (const tool of tools) {
		console.log(`- ${tool.description}`);
		if (tool.usage) console.log(`  ${tool.usage}`);
	}
	return exitCode;
}
