import {
	runnerChoiceEffort,
	type RunnerModelChoice,
} from "@tedix/api-contract/schemas/runner-routing";
import type { ChooseWorkToolResult } from "@tedix/api-contract/schemas/work-tool-choice";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { taskDifficulty } from "@tedix/api-contract/utils/runner-task-difficulty";
import { agentTraits } from "./agent-traits";
import { assignedExecutor, keepsItsTool } from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import {
	executorName,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import type { ToolLoad } from "./lane-tool-load";
import type { RunnerOffers } from "./runner-offers";
import {
	placementMenu,
	placementRoutes,
	routeMenuChoice,
	type PlacementOffer,
} from "./runner-placement-routes";
import type { ExecutorBudgets } from "./scheduler-pacing";

type MenuRoute = NonNullable<ReturnType<typeof routeMenuChoice>>;
type Candidate = {
	executor: LocalExecutor;
	settings: RunnerModelChoice | undefined;
};
type ScoringInputs = {
	item: DispatchItem;
	policy: RoutingPolicy;
	offer: PlacementOffer;
	eligible: readonly LocalExecutor[];
	difficulty: ReturnType<typeof taskDifficulty>;
	now: number;
	load: Record<LocalExecutor, ToolLoad>;
	budgets: ExecutorBudgets;
	offers: Pick<RunnerOffers, "route">;
	hasToolCapacity: (
		executor: LocalExecutor,
		load: Record<LocalExecutor, ToolLoad>,
		now: number,
	) => boolean;
};

function pacePressure({ pace, creditPace }: MenuRoute) {
	return creditPace?.ahead
		? 1
		: pace && pace.allowedPercent > 0
			? Math.min(
					1,
					Math.max(0, (pace.usedPercent / pace.allowedPercent - 0.7) / 0.3),
				)
			: 0;
}

/** Build the ordered scoring payload from the routes that can run now. */
export function buildPlacementOffer({
	item,
	policy,
	offer,
	eligible,
	difficulty,
	now,
	load,
	budgets,
	offers,
	hasToolCapacity,
}: ScoringInputs) {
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
	const unavailable: { route: string; why: string }[] = [];
	const candidates: Candidate[] = [];
	const tierRank = (settings: RunnerModelChoice) =>
		settings.difficulty === difficulty
			? 0
			: settings.difficulty === undefined
				? 1
				: 2;
	const tools = orderedExecutors.flatMap((executor) => {
		if (keepsItsTool(item) && executor !== from) {
			unavailable.push({
				route: executor,
				why: "Work is kept on its assigned executor",
			});
			return [];
		}
		if (!executorOrder.has(executor) && executor !== from) return [];
		const tool = policy.tools?.[executor];
		const menu = [...placementMenu(item, policy, executor, offer)].sort(
			(left, right) => tierRank(left) - tierRank(right),
		);
		if (!hasToolCapacity(executor, load, now)) {
			for (const settings of menu)
				unavailable.push({
					route: `${executor}/${settings.model}`,
					why: "runner has no available tool capacity",
				});
			return [];
		}
		const choices = new Map<RunnerModelChoice | undefined, MenuRoute>();
		for (const settings of menu) {
			const route = routeMenuChoice(offers, item, executor, settings, policy, {
				paceFallbackMenu: menu,
				load,
				offer,
				onRejected: (why) =>
					unavailable.push({ route: `${executor}/${settings.model}`, why }),
			});
			if (route) choices.set(route.paceFallbackChoice ?? settings, route);
		}
		if (
			!tool?.menu &&
			!menu.length &&
			!agentTraits(executor).hostedMultiProvider
		) {
			const route = routeMenuChoice(offers, item, executor, undefined, policy, {
				load,
				offer,
				onRejected: (why) => unavailable.push({ route: executor, why }),
			});
			if (route) choices.set(undefined, route);
		}
		if (!choices.size) return [];

		const offeredMenu = [...choices].map(([settings, route]) => {
			const choice = settings && {
				...settings,
				capabilities: route.placementCapabilities,
			};
			candidates.push({ executor, settings: choice });
			return choice;
		});
		const routes = [...choices.values()];
		const pressures = routes.map(pacePressure);
		const budget = budgets[executor];
		const toolLoad = load[executor];
		return [
			{
				executor,
				capabilities: choices.get(undefined)?.placementCapabilities,
				menu: offeredMenu[0] ? offeredMenu : undefined,
				strengths: tool?.strengths ?? executorName(executor, policy),
				examples: tool?.examples ?? [],
				load: {
					running: toolLoad?.running ?? 0,
					waiting: toolLoad?.waiting ?? 0,
					allowanceLeftPercent:
						budget?.remainingPercent !== undefined
							? Math.max(0, Math.min(100, budget.remainingPercent))
							: null,
					resetsAt:
						budget?.resetAt && budget.resetAt > now
							? new Date(budget.resetAt).toISOString()
							: null,
					...(pressures.some((value) => value > 0) && {
						pacePressure: pressures,
					}),
					...(routes.some((route) => route.providerCapacity) && {
						providerCapacity: routes.map(
							(route) => route.providerCapacity ?? null,
						),
					}),
					recent: toolLoad?.recent.total ? toolLoad.recent : null,
				},
			},
		];
	});
	return { candidates, unavailable, tools };
}

export function matchPlacementCandidate(
	candidates: readonly Candidate[],
	answer: ChooseWorkToolResult | undefined,
) {
	if (answer?.status !== "ok") return;
	return candidates.find(
		({ executor, settings }) =>
			executor === answer.executor &&
			(settings
				? settings.model === answer.selectedModel &&
					(runnerChoiceEffort(settings) ?? null) === answer.effort
				: answer.selectedModel === undefined && answer.effort === undefined),
	);
}

/** Drop allowance forecasts for an API that does not accept them. */
export function withoutAllowance<
	T extends { load?: { providerCapacity?: unknown } },
>(tools: readonly T[]) {
	return tools.map((tool) =>
		Array.isArray(tool.load?.providerCapacity)
			? {
					...tool,
					load: {
						...tool.load,
						providerCapacity: tool.load.providerCapacity.map((entry) => {
							if (!isRecord(entry)) return entry;
							const { allowance: _allowance, ...rest } = entry;
							return rest;
						}),
					},
				}
			: tool,
	);
}
