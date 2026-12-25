import {
	runnerChoiceEffort,
	type RunnerModelChoice,
	type RunnerRoutingPick,
} from "@tedix/api-contract/schemas/runner-routing";
import { agentTraits } from "./agent-traits";
import type { DispatchItem } from "./lane-dispatch-projection";
import { routePool, ruleFor } from "./lane-route-pool";
import { policyForWork } from "./runner-model-upgrades";
import {
	LocalExecutorPaceError,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import {
	placementWorkLabels,
	type PlacementOffer,
} from "./runner-offer-routing";
import type { RunnerOffers, SharedAccountCheck } from "./runner-offers";

/** The routes a pick may come from: the matching rule's, or all. */
export function placementRoutes(
	item: DispatchItem,
	policy: RoutingPolicy,
	offer: PlacementOffer,
) {
	const work = placementWorkLabels(item);
	return offer === "all"
		? routePool(work, policy).routes
		: ruleFor(work, policy).routes;
}

export function placementMenu(
	item: DispatchItem,
	policy: RoutingPolicy,
	executor: LocalExecutor,
	offer: PlacementOffer,
) {
	policy = policyForWork(policy, item);
	return (
		policy.tools?.[executor]?.menu ??
		placementRoutes(item, policy, offer).flatMap((route): RunnerModelChoice[] =>
			route.executor === executor && route.model
				? [
						{
							model: route.model,
							effort: route.effort,
							options: route.options,
							difficulty: route.tier,
						},
					]
				: [],
		)
	);
}

type MenuRouteOptions = Pick<
	NonNullable<Parameters<RunnerOffers["route"]>[3]>,
	"load" | "offer" | "sharedAccountCheck"
> & { onRejected?: (reason: string, paceHolds?: readonly string[]) => void };

export function routeMenuChoice(
	offers: Pick<RunnerOffers, "route">,
	item: DispatchItem,
	executor: LocalExecutor,
	modelChoice: RunnerModelChoice | undefined,
	policy: RoutingPolicy,
	{ load, offer, sharedAccountCheck, onRejected }: MenuRouteOptions,
) {
	if (
		agentTraits(executor).requiresPolicyWorkspaceModel &&
		modelChoice &&
		modelChoice.model !== policy.tedi
	) {
		onRejected?.(
			`this executor requires the configured workspace model ${policy.tedi}`,
		);
		return undefined;
	}
	try {
		const route = offers.route(item, executor, policy, {
			stick: true,
			modelChoice,
			load,
			offer,
			sharedAccountCheck,
		});
		return route.executor === executor ? route : undefined;
	} catch (error) {
		onRejected?.(
			String(error).slice(0, 200),
			error instanceof LocalExecutorPaceError ? error.holds : undefined,
		);
		return undefined;
	}
}

export function routeForSavedPick(
	offers: Pick<RunnerOffers, "liveOffer" | "route" | "toolLoad">,
	item: DispatchItem,
	policy: RoutingPolicy,
	pick: RunnerRoutingPick,
	sharedAccountCheck?: SharedAccountCheck,
) {
	const menu = placementMenu(
		item,
		policy,
		pick.executor,
		offers.liveOffer(policy),
	);
	const settings = menu.find(
		(choice) =>
			choice.model === pick.model &&
			(runnerChoiceEffort(choice) ?? null) === pick.effort,
	);
	const load = offers.toolLoad(Date.now());
	if (settings || (pick.model === null && menu.length === 0)) {
		const route = routeMenuChoice(
			offers,
			item,
			pick.executor,
			settings,
			policy,
			{ load, sharedAccountCheck },
		);
		return route;
	}
}
