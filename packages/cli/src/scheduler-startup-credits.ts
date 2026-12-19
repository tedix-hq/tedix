import {
	parseT3Model,
	type RoutingPolicy,
} from "@tedix/api-contract/schemas/runner-routing";
import { t3ProviderKey } from "@tedix/api-contract/utils/routing-route";
import { agentTraits } from "./agent-traits";

const DAY_MS = 24 * 60 * 60 * 1000;

export function startupCreditKey(executor: string, model: string | undefined) {
	if (agentTraits(executor).hostedMultiProvider) {
		try {
			const route = parseT3Model(model);
			return `${executor}/${t3ProviderKey(route.provider, route.model)}`;
		} catch {
			// Older receipts without a valid hosted model cannot identify a pool.
			return undefined;
		}
	}
	const separator = model?.indexOf("/") ?? -1;
	return model && separator > 0
		? `${executor}/${model.slice(0, separator)}`
		: executor;
}

export function startupCreditPace(
	credit: NonNullable<RoutingPolicy["startupCredits"]>[string],
	dailySpendUsd: number | undefined,
	now: number,
) {
	const expiresAt = Date.parse(credit.expiresAt);
	const daysLeft = (expiresAt - now) / DAY_MS;
	const targetDailyUsd = daysLeft > 0 ? credit.balanceUsd / daysLeft : 0;
	return {
		expiresAt,
		exhausted: credit.balanceUsd === 0 || daysLeft <= 0,
		dailySpendUsd,
		targetDailyUsd,
		ahead:
			dailySpendUsd === undefined ? undefined : dailySpendUsd > targetDailyUsd,
	};
}
