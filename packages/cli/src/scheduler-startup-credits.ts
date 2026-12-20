import {
	parseT3Model,
	type RoutingPolicy,
} from "@tedix/api-contract/schemas/runner-routing";
import { t3ProviderKey } from "@tedix/api-contract/utils/routing-route";
import { agentTraits } from "./agent-traits";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Migrate before discovery: a probe must never decide which provider owns money. */
export function migrateHostedCredits<
	T extends Pick<
		RoutingPolicy,
		"startupCredits" | "rules" | "tools" | "workModels"
	>,
>(policy: T): T {
	const credits = policy.startupCredits;
	const shared = credits?.["t3/opencode"];
	if (!credits || !shared) return policy;
	const keys = new Set<string>();
	const collect = (executor: string, model?: string) => {
		const key = startupCreditKey(executor, model);
		if (key?.startsWith("t3/opencode/")) keys.add(key);
	};
	for (const rule of policy.rules)
		for (const route of rule.routes) collect(route.executor, route.model);
	for (const choice of policy.tools?.t3?.menu ?? [])
		collect("t3", choice.model);
	for (const pin of policy.workModels ?? []) collect(pin.executor, pin.model);
	const next = { ...credits };
	delete next["t3/opencode"];
	const [only] = keys;
	const guard = "t3/opencode/*";
	if (Object.hasOwn(next, guard))
		throw new Error("Conflicting hosted credit entries");
	if (
		only &&
		only !== guard &&
		only.length <= 200 &&
		keys.size === 1 &&
		!Object.keys(next).some((key) => key.startsWith("t3/opencode/"))
	) {
		next[only] = shared;
		// Keep newly discovered namespaces outside the migrated grant.
		next[guard] = { ...shared, balanceUsd: 0 };
	} else {
		// Retain the amount for review. An unassigned balance never funds a route.
		next[guard] = shared;
	}
	return { ...policy, startupCredits: next };
}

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
