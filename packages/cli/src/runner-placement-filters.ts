import type { RunnerModelChoice } from "@tedix/api-contract/schemas/runner-routing";
import type { taskDifficulty } from "@tedix/api-contract/utils/runner-task-difficulty";
import { assignedExecutor, keepsItsTool } from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import { ruleFor } from "./lane-route-pool";
import {
	executorName,
	type ExecutorAvailability,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import {
	placementWorkLabels,
	type PlacementOffer,
} from "./runner-offer-routing";
import { placementMenu, placementRoutes } from "./runner-placement-routes";
import { backoffEta } from "./scheduler-backoff";
import type { ExecutorBudgets } from "./scheduler-budget";
import type { readRunnerDuties } from "./supervise-runner-records";
import { runnersForWork } from "./supervise-runner-schema";

export type ProjectRunnerHost = {
	options: { scope: readonly string[] };
	deps: { runners: typeof readRunnerDuties };
	ownerEnv: NodeJS.ProcessEnv;
};

/**
 * A project with dedicated runners can only use the executors they serve.
 * A project-scoped any-local runner does not name an executor.
 */
export function projectRunnerExecutors(
	item: DispatchItem,
	host: ProjectRunnerHost,
): ReadonlySet<string> | undefined {
	if (!item.projectId) return undefined;
	const scope = host.options.scope;
	const organization = scope.indexOf("--organization");
	if (organization < 0) return undefined;
	const workspace = scope.indexOf("--workspace");
	let duties: ReturnType<typeof runnersForWork>;
	try {
		duties = runnersForWork(
			host.deps.runners(host.ownerEnv),
			scope[organization + 1]!,
			item.projectId,
			workspace < 0 ? undefined : scope[workspace + 1],
		);
	} catch {
		return undefined;
	}
	const named = duties.filter(
		(duty) => duty.project === item.projectId && duty.executor !== "any-local",
	);
	return named.length ? new Set(named.map((duty) => duty.executor)) : undefined;
}

type PlacementMenuFilters = {
	item: DispatchItem;
	policy: RoutingPolicy;
	offer: PlacementOffer;
	eligible: readonly LocalExecutor[];
	difficulty: ReturnType<typeof taskDifficulty>;
	hasToolCapacity: (executor: LocalExecutor) => boolean;
	onRejected: (rejection: { route: string; why: string }) => void;
};

/** Yield menus in rule order, reporting exclusions alongside route rejections. */
export function* eligiblePlacementMenus({
	item,
	policy,
	offer,
	eligible,
	difficulty,
	hasToolCapacity,
	onRejected,
}: PlacementMenuFilters) {
	const from = String(assignedExecutor(item));
	const executorOrder = new Map<LocalExecutor, number>();
	for (const route of placementRoutes(item, policy, offer))
		if (!executorOrder.has(route.executor))
			executorOrder.set(route.executor, executorOrder.size);
	const orderedExecutors = [...new Set(eligible)].sort(
		(left, right) =>
			(executorOrder.get(left) ?? Number.MAX_SAFE_INTEGER) -
			(executorOrder.get(right) ?? Number.MAX_SAFE_INTEGER),
	);
	const tierRank = (settings: RunnerModelChoice) =>
		settings.difficulty === difficulty
			? 0
			: settings.difficulty === undefined
				? 1
				: 2;
	for (const executor of orderedExecutors) {
		if (keepsItsTool(item) && executor !== from) {
			onRejected({
				route: executor,
				why: "Work is kept on its assigned executor",
			});
			continue;
		}
		if (!executorOrder.has(executor) && executor !== from) continue;
		const menu = [...placementMenu(item, policy, executor, offer)].sort(
			(left, right) => tierRank(left) - tierRank(right),
		);
		if (!hasToolCapacity(executor)) {
			for (const settings of menu)
				onRejected({
					route: `${executor}/${settings.model}`,
					why: "runner has no available tool capacity",
				});
			continue;
		}
		yield { executor, menu };
	}
}

/** Says why the task waits when every tool its rule offers is unavailable. */
export function placementToolsUnavailable(
	item: DispatchItem,
	policy: RoutingPolicy,
	offer: PlacementOffer,
	now: number,
	budgets: ExecutorBudgets,
	availability: Record<LocalExecutor, ExecutorAvailability>,
) {
	const tools = placementRoutes(item, policy, offer).map((route) => ({
		executor: route.executor,
		until: budgets[route.executor]?.backoffUntil ?? 0,
	}));
	if (
		!tools.length ||
		tools.some(
			(tool) => tool.until <= now && availability[tool.executor]?.available,
		)
	)
		return;
	const next = tools
		.filter((tool) => tool.until > now)
		.sort((a, b) => a.until - b.until)[0];
	const rule = ruleFor(placementWorkLabels(item), policy);
	const text = `${offer === "all" ? "All configured tools" : `All tools for this kind of task (the “${rule.name}” routing rule)`} are unavailable right now${
		next
			? `; next back: ${executorName(next.executor, policy)} at ${backoffEta(next.until)}`
			: ""
	}.`;
	return { text, next };
}
