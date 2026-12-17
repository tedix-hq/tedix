import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import {
	creditBalanceConstraint,
	creditBudgetWindow,
	creditPoolReading,
} from "@tedix/api-contract/utils/credit-pool-pacing";
import { routeCreditPoolId } from "@tedix/api-contract/utils/runner-providers";
import { sumRoutingSpendSince } from "@tedix/db/queries/work-items/routing-outcome-summaries";
import { isD1CoreStore } from "@tedix/db/core-store/scope";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { BaseContext } from "../rpc/orpc";

export async function readProviderCreditUsage(
	context: BaseContext,
	orgId: string,
	providers: RunnerProviders,
	now: number,
	budgetMs?: number,
) {
	// Provider settings are only persisted in the Postgres runner policy.
	if (isD1CoreStore(context.env)) return [];
	const reads = new Map<string, ReturnType<typeof sumRoutingSpendSince>>();
	return Promise.all(
		Object.entries(providers).flatMap(([id, provider]) => {
			const pool = provider.creditPool;
			if (!pool || !provider.enabled) return [];
			const { name } = provider;
			if (!pool.balance || creditBalanceConstraint(pool, now))
				return [Promise.resolve(creditPoolReading(id, name, pool, now, null))];
			const since = new Date(pool.balance.asOf).toISOString();
			const until = new Date(now).toISOString();
			const windowStart = pool.budget
				? new Date(
						creditBudgetWindow(pool.budget.period, now).start,
					).toISOString()
				: since;
			const key = `${since}/${windowStart}`;
			let read = reads.get(key);
			if (!read) {
				read = sumRoutingSpendSince(context.db, {
					orgId,
					since,
					until,
					windowStart,
					budgetMs,
				});
				reads.set(key, read);
			}
			return [
				read.then(
					(rows) => {
						let sinceBalanceUsd = 0;
						let inWindowUsd = 0;
						for (const row of rows) {
							if (routeCreditPoolId(providers, row) !== id) continue;
							sinceBalanceUsd += row.costUsd;
							inWindowUsd += row.windowUsd;
						}
						return creditPoolReading(id, name, pool, now, {
							sinceBalanceUsd,
							inWindowUsd,
						});
					},
					(error: unknown) => {
						console.warn(
							"Provider credit usage unavailable",
							safeExceptionTopology(error),
						);
						return creditPoolReading(id, name, pool, now, null);
					},
				),
			];
		}),
	);
}
