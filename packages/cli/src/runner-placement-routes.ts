import {
	runnerChoiceEffort,
	type RunnerModelChoice,
	type RunnerRoutingPick,
} from "@tedix/api-contract/schemas/runner-routing";
import { agentTraits } from "./agent-traits";
import { routingLabels } from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import { routePool, ruleFor } from "./lane-route-pool";
import type { LocalExecutor, RoutingPolicy } from "./lane-routing";
import type { RunnerOffers } from "./runner-offers";

export type PlacementOffer = ReturnType<RunnerOffers["liveOffer"]>;

export function placementWorkLabels(item: DispatchItem) {
	const { tags, size } = item.metadata ?? {};
	return {
		...routingLabels(item),
		tags: Array.isArray(tags)
			? tags.filter((tag): tag is string => typeof tag === "string")
			: [],
		size: typeof size === "string" ? size : undefined,
		deadline: item.deadline ?? item.dueDate ?? undefined,
	};
}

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
	"paceFallbackMenu" | "load" | "offer"
> & { onRejected?: (reason: string) => void };

export function routeMenuChoice(
	offers: Pick<RunnerOffers, "route">,
	item: DispatchItem,
	executor: LocalExecutor,
	modelChoice: RunnerModelChoice | undefined,
	policy: RoutingPolicy,
	{ paceFallbackMenu, load, offer, onRejected }: MenuRouteOptions,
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
			paceFallbackMenu,
			load,
			offer,
		});
		return route.executor === executor ? route : undefined;
	} catch (error) {
		onRejected?.(String(error).slice(0, 200));
		return undefined;
	}
}

export function routeForSavedPick(
	offers: Pick<RunnerOffers, "liveOffer" | "route" | "toolLoad">,
	item: DispatchItem,
	policy: RoutingPolicy,
	pick: RunnerRoutingPick,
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
			{ load },
		);
		if (
			route &&
			(!route.paceFallbackChoice || route.paceFallbackChoice === settings)
		)
			return route;
	}
	if (settings && agentTraits(pick.executor).hostedMultiProvider) {
		// A picked lower tier can still be eligible through its higher tier.
		for (const choice of menu) {
			if (choice === settings) continue;
			const fallback = routeMenuChoice(
				offers,
				item,
				pick.executor,
				choice,
				policy,
				{
					paceFallbackMenu: menu,
					load,
				},
			);
			if (fallback?.paceFallbackChoice === settings) return fallback;
		}
	}
}
