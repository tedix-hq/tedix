import { t3ProviderKey } from "@tedix/api-contract/utils/routing-route";
import { localRouteBackoffs } from "./lane-route-health";
import type { LocalExecutor } from "./lane-routing";
import type { ToolLoad } from "./lane-tool-load";
import type { BudgetSnapshot } from "./scheduler-budget";
import { hostedAgentAdapters } from "./t3";

export function offerBackoffReason(
	directory: string,
	executor: LocalExecutor,
	model: string | undefined,
	backoffs: BudgetSnapshot["providerBackoffs"],
	load?: Record<LocalExecutor, ToolLoad>,
) {
	const hosted = hostedAgentAdapters.get(executor);
	if (hosted && model) {
		let route: ReturnType<typeof hosted.parseRoute> | undefined;
		try {
			route = hosted.parseRoute(model);
		} catch {
			// Placement reports invalid model routes.
		}
		if (route) {
			const provider = t3ProviderKey(route.provider, route.model);
			const until = Math.max(
				backoffs?.[provider]?.backoffUntil ?? 0,
				backoffs?.[route.provider]?.backoffUntil ?? 0,
				backoffs?.[model]?.backoffUntil ?? 0,
			);
			if (until > Date.now())
				return `${executor}/${provider}: provider backoff until ${new Date(until).toISOString()}`;
		}
	}
	const byModel = load
		? load[executor]?.routeBackoffs
		: localRouteBackoffs(directory, Date.now()).get(executor);
	const backoff = byModel?.get(model ?? null);
	if (!backoff || backoff.until <= Date.now()) return;
	return (
		`${executor}${model ? ` / ${model}` : ""}: infrastructure backoff until ${new Date(backoff.until).toISOString()} after repeated infrastructure failures within 30 minutes` +
		(backoff.reason ? `; latest failure: ${backoff.reason}` : "")
	);
}
