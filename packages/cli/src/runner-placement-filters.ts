import { resolve } from "node:path";
import type { RunnerModelChoice } from "@tedix/api-contract/schemas/runner-routing";
import type { taskDifficulty } from "@tedix/api-contract/utils/runner-task-difficulty";
import {
	assignedExecutor,
	keepsItsTool,
	requiredRepository,
} from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import { ruleFor } from "./lane-route-pool";
import {
	executorName,
	type ExecutorAvailability,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import type { ServeOptions } from "./lane-serve-options";
import {
	placementWorkLabels,
	type PlacementOffer,
} from "./runner-offer-routing";
import { placementMenu, placementRoutes } from "./runner-placement-routes";
import { runnerOnMenu } from "./runner-policy-client";
import { backoffEta } from "./scheduler-backoff";
import type { ExecutorBudgets } from "./scheduler-budget";
import type { readRunnerDuties } from "./supervise-runner-records";
import { type RunnerDuty, runnersForWork } from "./supervise-runner-schema";

export type ProjectRunnerHost = {
	options: { scope: readonly string[] };
	deps: { runners: typeof readRunnerDuties };
	ownerEnv: NodeJS.ProcessEnv;
};

/** The enabled runners on this machine that serve only this Work's project. */
function projectRunners(
	item: DispatchItem,
	host: ProjectRunnerHost,
): RunnerDuty[] {
	if (!item.projectId) return [];
	const scope = host.options.scope;
	const organization = scope.indexOf("--organization");
	if (organization < 0) return [];
	const workspace = scope.indexOf("--workspace");
	try {
		return runnersForWork(
			host.deps.runners(host.ownerEnv),
			scope[organization + 1]!,
			item.projectId,
			workspace < 0 ? undefined : scope[workspace + 1],
		).filter((duty) => duty.project === item.projectId);
	} catch {
		return [];
	}
}

/**
 * A project with dedicated runners can only use the executors they serve.
 * A project-scoped any-local runner does not name an executor.
 */
export function projectRunnerExecutors(
	item: DispatchItem,
	host: ProjectRunnerHost,
): ReadonlySet<string> | undefined {
	const named = projectRunners(item, host).filter(
		(duty) => duty.executor !== "any-local",
	);
	return named.length ? new Set(named.map((duty) => duty.executor)) : undefined;
}

/**
 * Why a runner without a project leaves Work that names no repository: the
 * project has its own runner here with another repository, and this runner
 * would check out the wrong one. Read on each pass, never cached, so the Work
 * can start here again once that project runner is turned off.
 */
export function leftToProjectRunner(
	host: ProjectRunnerHost & {
		options: Pick<ServeOptions, "project" | "repo">;
		organizationPolicy: Parameters<typeof runnerOnMenu>[1];
	},
	item: DispatchItem,
): string | undefined {
	if (host.options.project || requiredRepository(item)) return;
	const serving = projectRunners(item, host).filter((duty) =>
		runnerOnMenu(duty, host.organizationPolicy),
	);
	if (
		serving.length &&
		!serving.some((duty) => resolve(duty.repo) === resolve(host.options.repo))
	)
		return "Work names no repository; its project has its own runner with another repository, which starts it";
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
