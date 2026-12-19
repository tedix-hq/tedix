import {
	runnerChoiceEffort,
	type RunnerModelChoice,
} from "@tedix/api-contract/schemas/runner-routing";
import type { ChooseWorkToolResult } from "@tedix/api-contract/schemas/work-tool-choice";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { taskDifficulty } from "@tedix/api-contract/utils/runner-task-difficulty";
import { agentTraits } from "./agent-traits";
import type { DispatchItem } from "./lane-dispatch-projection";
import {
	executorName,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import type { ToolLoad } from "./lane-tool-load";
import type { PlacementOffer } from "./runner-offer-routing";
import type { RunnerOffers } from "./runner-offers";
import { eligiblePlacementMenus } from "./runner-placement-filters";
import { routeMenuChoice } from "./runner-placement-routes";
import type { ExecutorBudgets } from "./scheduler-budget";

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
	const unavailable: { route: string; why: string }[] = [];
	const candidates: Candidate[] = [];
	const menus = eligiblePlacementMenus({
		item,
		policy,
		offer,
		eligible,
		difficulty,
		hasToolCapacity: (executor) => hasToolCapacity(executor, load, now),
		onRejected: (rejection) => unavailable.push(rejection),
	});
	const tools = Array.from(menus, ({ executor, menu }) => {
		const tool = policy.tools?.[executor];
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
	}).flat();
	return { candidates, unavailable, tools };
}

function matchPlacementCandidate(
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

type PlacementMenu = ReturnType<typeof buildPlacementOffer>;
type AskForPlacement = (options?: {
	tools?: PlacementMenu["tools"];
	shadow?: boolean;
}) => Promise<ChooseWorkToolResult | undefined>;

export async function selectPlacementCandidate(
	live: PlacementMenu,
	reviewLane: string | undefined,
	ask: AskForPlacement,
	onOutsideMenu: () => void,
) {
	const { candidates, tools } = live;
	const differentTools = tools.filter(
		({ executor }) => executor !== reviewLane,
	);
	const differentCandidates = candidates.filter(
		({ executor }) => executor !== reviewLane,
	);
	const preferDifferent =
		differentTools.length > 0 && differentTools.length < tools.length;
	// Prefer a different harness only among runnable choices. If Clef
	// cannot use the preferred routes, offer the remaining fallback too.
	let answer = preferDifferent
		? await ask({ tools: differentTools })
		: undefined;
	let target = matchPlacementCandidate(differentCandidates, answer);
	let selectedCandidates = differentCandidates;
	if (!target) {
		selectedCandidates = candidates;
		answer = await ask();
		target = matchPlacementCandidate(candidates, answer);
	}
	if (!target && answer?.status === "ok") {
		onOutsideMenu();
		answer = await ask();
		target = matchPlacementCandidate(candidates, answer);
	}
	return { answer, target, selectedCandidates };
}

function candidateSettings({ executor, settings }: Candidate) {
	return {
		executor,
		model: settings?.model ?? null,
		effort: settings ? (runnerChoiceEffort(settings) ?? null) : null,
	};
}

function candidateKey(candidate: Candidate) {
	const { executor, model, effort } = candidateSettings(candidate);
	return JSON.stringify([executor, model, effort]);
}

/** Compare the live pick with what Clef would pick from every runnable route. */
export async function comparePlacementOffers(
	all: PlacementMenu,
	liveCandidates: readonly Candidate[],
	target: Candidate,
	ask: AskForPlacement,
) {
	const hostedChoices = all.candidates.flatMap(({ executor, settings }) => {
		if (!settings || !agentTraits(executor).hostedMultiProvider) return [];
		const effort = runnerChoiceEffort(settings);
		return [`${executor}/${settings.model}${effort ? ` (${effort})` : ""}`];
	});
	const keys = (candidates: readonly Candidate[]) =>
		JSON.stringify(candidates.map(candidateKey).sort());
	const base = {
		offer: "all" as const,
		liveChoices: liveCandidates.length,
		choices: all.candidates.length,
	};
	// The same offer gets the same pick; only a different menu is sent.
	const sameOffer = keys(all.candidates) === keys(liveCandidates);
	if (sameOffer)
		return {
			hostedChoices,
			shadow: { ...base, sameOffer, agrees: true },
			summary: `All routes offer the same ${base.choices} choices as the rules`,
		};
	const reply = all.candidates.length
		? await ask({ tools: all.tools, shadow: true })
		: undefined;
	const picked = matchPlacementCandidate(all.candidates, reply);
	const selected = picked ? candidateSettings(picked) : null;
	const agrees = !!picked && candidateKey(picked) === candidateKey(target);
	const shadow = {
		...base,
		sameOffer,
		status: reply?.status ?? "failed",
		selected,
		agrees,
		reason: (
			(reply?.status === "ok" ? reply.reason : undefined) ??
			reply?.scoring?.summary ??
			reply?.reason ??
			"Shadow request failed"
		).slice(0, 300),
	};
	const summary = `All routes offer ${shadow.choices} choices (rules: ${shadow.liveChoices}); Clef would pick ${selected ? `${selected.executor}${selected.model ? ` on ${selected.model}` : ""}` : "nothing"} (${agrees ? "same as" : "differs from"} the live pick)`;
	return { hostedChoices, shadow, summary };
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
