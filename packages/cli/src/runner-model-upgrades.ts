import type { ModelUpgrade } from "@tedix/api-contract/schemas/runner-policy";
import type { RoutingPolicy } from "@tedix/api-contract/schemas/runner-routing";
import { laneDispatchModelRequirement } from "@tedix/api-contract/schemas/work-execution";
import { keepsItsTool } from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import type { T3Status } from "./t3";
import { agentTraits } from "./agent-traits";

// Never serialize a trial in the offline policy or use it on another runner.
const live = new WeakMap<
	RoutingPolicy,
	{ upgrades: ModelUpgrade[]; until: number }
>();

export function availableVersions(providers: T3Status["providers"] = []) {
	return providers
		.flatMap((provider) =>
			provider.available
				? (provider.models ?? [])
						.filter((row) =>
							/claude-(opus|sonnet|haiku|fable)-\d+-\d+$/.test(row.id),
						)
						.map((row) => `${provider.id}/${row.id}`)
						.filter((id) => id.length <= 160)
				: [],
		)
		.slice(0, 48);
}

export function setUpgrades(
	policy: RoutingPolicy,
	upgrades: ModelUpgrade[],
	available: string[],
	until: number,
) {
	live.set(policy, {
		upgrades: upgrades.filter(
			(x) => available.includes(x.from) && available.includes(x.to),
		),
		until,
	});
}

export function policyForWork(
	policy: RoutingPolicy,
	item: Pick<
		DispatchItem,
		"metadata" | "id" | "executorType" | "executorId" | "riskLevel"
	>,
) {
	const state = live.get(policy);
	if (
		!state?.upgrades.length ||
		Date.now() >= state.until ||
		keepsItsTool(item) ||
		laneDispatchModelRequirement(item.metadata?.laneDispatch)
	)
		return policy;
	const bucket = Number.parseInt(item.id.slice(0, 8), 16) % 100;
	const selected = new Map<string, string>();
	for (const { from, to, stage } of state.upgrades) {
		if (
			stage === "promoted" ||
			(item.riskLevel === "low" &&
				(!item.metadata?.routingRisk || item.metadata.routingRisk === "low") &&
				((stage === "trial" && bucket < 10) ||
					(stage === "limited" && bucket < 50)))
		)
			selected.set(from, to);
	}
	if (!selected.size) return policy;
	const replace = <T extends { model?: string }>(row: T) => {
		const model = row.model && selected.get(row.model);
		return model ? { ...row, model } : row;
	};
	const tools = { ...policy.tools };
	for (const rule of policy.rules) {
		for (const { executor } of rule.routes) {
			const tool = policy.tools?.[executor];
			if (
				tool?.menu &&
				tools[executor] === tool &&
				agentTraits(executor).hostedMultiProvider
			)
				tools[executor] = { ...tool, menu: tool.menu.map(replace) };
		}
	}
	return {
		...policy,
		rules: policy.rules.map((rule) => ({
			...rule,
			routes: rule.routes.map((route) =>
				agentTraits(route.executor).hostedMultiProvider
					? replace(route)
					: route,
			),
		})),
		tools: policy.tools && tools,
	};
}
