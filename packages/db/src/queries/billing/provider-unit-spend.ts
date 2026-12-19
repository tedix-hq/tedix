/** Daily provider-unit spend for cost-anomaly checks. */

import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	type BillingProviderUsage,
	billingProviderUsage as schemaBillingProviderUsage,
} from "../../schema/billing-usage";

/** Daily provider-unit spend with the same anomaly shape as token spend. */
export interface DailyProviderUnitSpend {
	usageKind: BillingProviderUsage["usageKind"];
	asOf: string;
	dailyMicros: number;
	dailyQuantity: number;
	sevenDayAvgDailyMicros: number;
	/** 0 = normal, 0.5 = >2x baseline, 1 = >3x baseline. */
	anomalyScore: number;
}

/**
 * Daily spend for one provider-usage kind, for anomaly detection.
 *
 * `getDailySpendRate` only reads `tedi_call_costs`, so the 9am cost-anomaly
 * check has been blind to every non-token compute class — including workstation
 * containers, the one class a tedi escalates to deliberately and the one where a
 * leaked lease burns money with no conversation to attribute it to.
 *
 * Baseline is the 7 days BEFORE the current window, matching the token check, so
 * the two scores mean the same thing when they appear side by side.
 */
export async function getDailyProviderUnitSpend(
	db: DbClient,
	options: {
		usageKind: BillingProviderUsage["usageKind"];
		organizationId?: string | null;
		now?: string;
		lookbackDays?: number;
	},
): Promise<DailyProviderUnitSpend> {
	const now = options.now ? new Date(options.now) : new Date();
	const lookbackDays = options.lookbackDays ?? 1;
	const windowStart = new Date(
		now.getTime() - lookbackDays * 24 * 60 * 60 * 1000,
	);
	const baselineStart = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);
	const usage = coreTable(db, schemaBillingProviderUsage);
	const orgFilter = options.organizationId
		? [eq(usage.organizationId, options.organizationId)]
		: [];

	const [current] = await db
		.select({
			micros: sql<number>`COALESCE(SUM(${usage.providerCostMicros}), 0)`,
			quantity: sql<number>`COALESCE(SUM(${usage.quantity}), 0)`,
		})
		.from(usage)
		.where(
			and(
				...orgFilter,
				eq(usage.usageKind, options.usageKind),
				gte(usage.occurredAt, windowStart.toISOString()),
			),
		);

	const [baseline] = await db
		.select({
			micros: sql<number>`COALESCE(SUM(${usage.providerCostMicros}), 0)`,
		})
		.from(usage)
		.where(
			and(
				...orgFilter,
				eq(usage.usageKind, options.usageKind),
				gte(usage.occurredAt, baselineStart.toISOString()),
				lt(usage.occurredAt, windowStart.toISOString()),
			),
		);

	const dailyMicros = Number(current?.micros ?? 0);
	const sevenDayAvgDailyMicros = Number(baseline?.micros ?? 0) / 7;
	// No baseline means no history to be anomalous against — a first-ever row is
	// not a spike, and scoring it as one would make the very first workstation
	// lease page someone.
	const anomalyScore =
		sevenDayAvgDailyMicros <= 0
			? 0
			: dailyMicros > sevenDayAvgDailyMicros * 3
				? 1
				: dailyMicros > sevenDayAvgDailyMicros * 2
					? 0.5
					: 0;

	return {
		anomalyScore,
		asOf: now.toISOString(),
		dailyMicros,
		dailyQuantity: Number(current?.quantity ?? 0),
		sevenDayAvgDailyMicros,
		usageKind: options.usageKind,
	};
}
