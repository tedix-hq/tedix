import {
	pickByRoutingMode,
	ROUTING_MIN_ATTEMPTS,
	type RoutingCandidate,
} from "@tedix/api-contract/utils/routing-mode";
import { percent, type RetuneChange } from "./routing-retune-change";
import type { ToolStats } from "./routing-retune-stats";

const describeStats = (executor: string, stats: ToolStats) =>
	`${executor} ${percent(stats.successRate)} success over ${stats.attempts} attempts, $${stats.costPerSuccessUsd!.toFixed(2)} per success`;

/**
 * The measured choice the routing mode makes for a rule's routes. Only tools
 * with enough measured outcomes influence the pick; an unmeasured route
 * keeps its place. The first route is the owner's order: it yields only when
 * both it and the pick have a measured cost and the pick beats it on the
 * mode's measure (a higher success rate for Quality, a lower cost otherwise).
 */
export function retuneRuleRoutes(
	ruleName: string,
	routes: readonly { executor: string }[],
	perTool: ReadonlyMap<string, ToolStats>,
	resolved: Parameters<typeof pickByRoutingMode>[1],
	changes: RetuneChange[],
	successMargin?: number,
) {
	if (routes.length < 2) return [...routes];
	const candidates: RoutingCandidate[] = routes.map((route) => {
		const stats = perTool.get(route.executor);
		return {
			key: route.executor,
			attempts: stats?.attempts ?? 0,
			successRate: stats?.attempts ? stats.successRate : null,
			costPerSuccessUsd: stats?.costPerSuccessUsd ?? null,
		};
	});
	const pick = pickByRoutingMode(candidates, resolved, successMargin);
	if (!pick || routes[0]!.executor === pick.key) return [...routes];
	const winner = routes.findIndex((route) => route.executor === pick.key);
	if (winner < 0) return [...routes];
	const head = perTool.get(routes[0]!.executor);
	const picked = perTool.get(pick.key);
	if (
		!head ||
		!picked ||
		head.attempts < ROUTING_MIN_ATTEMPTS ||
		head.costPerSuccessUsd === null ||
		picked.costPerSuccessUsd === null
	)
		return [...routes];
	const gain =
		resolved.mode === "quality"
			? picked.successRate > head.successRate
			: picked.costPerSuccessUsd < head.costPerSuccessUsd;
	if (!gain) return [...routes];
	changes.push({
		field: `rules.${ruleName}`,
		reason: `moved ${pick.key} ahead of ${routes[0]!.executor}: ${pick.reason} Measured: ${describeStats(pick.key, picked)} vs ${describeStats(routes[0]!.executor, head)}.`,
	});
	return [routes[winner]!, ...routes.filter((_, index) => index !== winner)];
}
