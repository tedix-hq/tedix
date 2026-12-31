import {
	effortSchema,
	t3OptionsSchema,
} from "@tedix/api-contract/schemas/runner-routing";
import { agentTraits } from "./agent-traits";
import { routingLabels } from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import type { Receipt } from "./lane-receipts";
import { ruleFor } from "./lane-route-pool";
import {
	LocalExecutorPreflightError,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import type { RunnerOffers } from "./runner-offers";

/** A resumed session keeps the executor its Attempt and lease are bound to. */
export function routeAdoptedSession(
	offers: Pick<RunnerOffers, "route" | "modelAllowance">,
	item: DispatchItem,
	policy: RoutingPolicy,
	adopted: Receipt,
	adoptedExecutor: LocalExecutor | undefined,
) {
	const routed = (() => {
		try {
			return offers.route(item, adoptedExecutor, policy, {
				stick: true,
				resuming: true,
			});
		} catch (error) {
			if (
				error instanceof LocalExecutorPreflightError ||
				item.metadata?.localDesktop
			)
				throw error;
			const metadata = item.metadata ?? {};
			const rule = ruleFor(
				{
					tags: Array.isArray(metadata.tags)
						? metadata.tags.filter(
								(tag): tag is string => typeof tag === "string",
							)
						: [],
					size: typeof metadata.size === "string" ? metadata.size : undefined,
					...routingLabels(item),
				},
				policy,
			);
			const match = rule.routes.find(
				(route) => route.executor === adoptedExecutor,
			);
			return {
				executor: adoptedExecutor,
				model: match?.model,
				effort: match?.effort,
				permission: match?.permission,
				options: match?.options,
				tier: undefined,
				tiered: false,
				limits: match?.limits,
				headroom: undefined,
				pace: undefined,
				skipped: [] as string[],
				difficulty: undefined,
				reason: "Resumed the existing executor and model.",
				balance: undefined,
			};
		}
	})();
	const retainedRouting = adopted.routing;
	const retainsChoice =
		retainedRouting?.decider === "Clef" || retainedRouting?.decider === "Jev";
	const supportsModelOptions = adoptedExecutor
		? agentTraits(adoptedExecutor).supportsModelOptions
		: false;
	const model = adopted.model ?? routed.model;
	return {
		...routed,
		// A fresh route can name another subscription than the resumed model's.
		...(adoptedExecutor &&
			(model !== routed.model || adoptedExecutor !== routed.executor) &&
			offers.modelAllowance(item, adoptedExecutor, model, policy)),
		rule: "restart-resume",
		executor: adoptedExecutor!,
		model,
		// A hosted run takes its effort through its model options.
		...(supportsModelOptions && { effort: undefined }),
		...(retainedRouting &&
			(retainsChoice || supportsModelOptions) &&
			(supportsModelOptions
				? { options: t3OptionsSchema.safeParse(retainedRouting.options).data }
				: { effort: effortSchema.safeParse(retainedRouting.effort).data })),
	};
}
