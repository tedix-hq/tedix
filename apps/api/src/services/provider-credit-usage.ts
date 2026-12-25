import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import {
	creditBalanceConstraint,
	creditBudgetWindow,
	creditPoolReading,
} from "@tedix/api-contract/utils/credit-pool-pacing";
import { routeCreditPoolId } from "@tedix/api-contract/utils/runner-provider-resolution";
import { readBedrockMeterSpend } from "@tedix/db/queries/billing/bedrock-usage";
import { sumRoutingSpendSince } from "@tedix/db/queries/work-items/routing-outcome-summaries";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { BaseContext } from "../rpc/orpc";

/**
 * The meter normally covers a call within 40 minutes (15-minute buckets, a
 * 10-minute settle, a 15-minute cron). Older coverage hides chat spend.
 */
export const BEDROCK_METER_STALE_MS = 2 * 60 * 60 * 1000;

export async function readProviderCreditUsage(
	context: BaseContext,
	orgId: string,
	providers: RunnerProviders,
	now: number,
	budgetMs?: number,
) {
	const reads = new Map<string, ReturnType<typeof sumRoutingSpendSince>>();
	const routingSpend = (since: string, windowStart: string) => {
		const key = `${since}/${windowStart}`;
		let read = reads.get(key);
		if (!read) {
			read = sumRoutingSpendSince(context.db, {
				orgId,
				since,
				until: new Date(now).toISOString(),
				windowStart,
				budgetMs,
			});
			reads.set(key, read);
		}
		return read;
	};
	return Promise.all(
		Object.entries(providers).flatMap(([id, provider]) => {
			const pool = provider.creditPool;
			if (!pool || !provider.enabled) return [];
			const { name } = provider;
			if (!pool.balance || creditBalanceConstraint(pool, now))
				return [Promise.resolve(creditPoolReading(id, name, pool, now, null))];
			const since = new Date(pool.balance.asOf).toISOString();
			const windowStart = pool.budget
				? new Date(
						creditBudgetWindow(pool.budget.period, now).start,
					).toISOString()
				: since;
			const read = async () => {
				const meter = pool.awsAccountId
					? await readBedrockMeterSpend(context.db, {
							organizationId: orgId,
							accountId: pool.awsAccountId,
							since,
							windowStart,
						})
					: undefined;
				// Without current meter coverage, chats outside Work stay invisible.
				if (
					meter === null ||
					(meter &&
						(meter.unpricedRows > 0 ||
							now - Date.parse(meter.coveredThrough) > BEDROCK_METER_STALE_MS))
				)
					return creditPoolReading(id, name, pool, now, null);
				// The meter already holds runner calls before its horizon.
				const runnerSince =
					meter && meter.coveredThrough > since ? meter.coveredThrough : since;
				let sinceBalanceUsd = meter?.sinceUsd ?? 0;
				let inWindowUsd = meter?.inWindowUsd ?? 0;
				for (const row of await routingSpend(runnerSince, windowStart)) {
					if (routeCreditPoolId(providers, row) !== id) continue;
					sinceBalanceUsd += row.costUsd;
					inWindowUsd += row.windowUsd;
				}
				let measuredUsd: number | null = null;
				if (pool.balance?.reportedSpentUsd !== undefined) {
					const start = new Date(
						creditBudgetWindow(pool.budget?.period ?? "day", now).start,
					).toISOString();
					// A display figure: its failure must not hold the pool.
					try {
						let total = 0;
						for (const row of await routingSpend(start, start))
							if (routeCreditPoolId(providers, row) === id)
								total += row.costUsd;
						measuredUsd = total;
					} catch (error) {
						console.warn(
							"Provider credit measured spend unavailable",
							safeExceptionTopology(error),
						);
					}
				}
				return creditPoolReading(id, name, pool, now, {
					sinceBalanceUsd,
					inWindowUsd,
					measuredUsd,
				});
			};
			return [
				read().catch((error: unknown) => {
					console.warn(
						"Provider credit usage unavailable",
						safeExceptionTopology(error),
					);
					return creditPoolReading(id, name, pool, now, null);
				}),
			];
		}),
	);
}
