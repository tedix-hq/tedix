import type { BillingMeterId } from "@tedix/api-contract/utils/billing-meters";
import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { billingCreditConsumptions as consumptions } from "../../schema-pg/tables/billing";

/** The credit kind a meter's charges post as. */
export const METER_CREDIT_KIND = {
	tool_runs: "code_run",
	background_work: "service",
	storage: "service",
} as const;

function meterChargePredicate(meter: BillingMeterId) {
	if (meter === "tool_runs")
		// Wallet flushes charged each run before the meter took over; counting
		// them keeps a mid-period cutover from billing the allowance twice.
		return and(
			eq(consumptions.kind, METER_CREDIT_KIND[meter]),
			sql`(${consumptions.sourceRef} LIKE 'meter:tool_runs:%' OR ${consumptions.sourceRef} LIKE 'wallet:%')`,
		);
	return and(
		eq(consumptions.kind, METER_CREDIT_KIND[meter]),
		sql`${consumptions.sourceRef} LIKE ${`meter:${meter}:%`}`,
	);
}

export function meterChargedCreditsQuery(
	db: DbClient,
	input: {
		organizationId: string;
		periodStart: string;
		meter: BillingMeterId;
		usageResetThroughMs?: number | null;
	},
) {
	return db
		.select({ total: sql<number>`COALESCE(SUM(${consumptions.credits}), 0)` })
		.from(consumptions)
		.where(
			and(
				eq(consumptions.organizationId, input.organizationId),
				eq(consumptions.periodStart, input.periodStart),
				meterChargePredicate(input.meter),
				input.meter === "tool_runs" && input.usageResetThroughMs != null
					? sql`starts_with(${consumptions.sourceRef}, ${toolRunResetChargePrefix(input.periodStart, input.usageResetThroughMs)})`
					: undefined,
			),
		);
}

export function toolRunResetChargePrefix(
	periodStart: string,
	throughMs: number,
) {
	return `meter:tool_runs:settle:${periodStart}:reset:${throughMs}:`;
}

/** Every meter's charged credits this period, read in one batch. */
export async function getChargedCreditsByMeter(
	db: DbClient,
	input: {
		organizationId: string;
		periodStart: string;
		usageResetThroughMs?: number | null;
	},
): Promise<Record<BillingMeterId, number>> {
	const [toolRuns, backgroundWork, storage] = await db.batch([
		meterChargedCreditsQuery(db, { ...input, meter: "tool_runs" }),
		meterChargedCreditsQuery(db, { ...input, meter: "background_work" }),
		meterChargedCreditsQuery(db, { ...input, meter: "storage" }),
	]);
	return {
		tool_runs: Number(toolRuns[0]?.total ?? 0),
		background_work: Number(backgroundWork[0]?.total ?? 0),
		storage: Number(storage[0]?.total ?? 0),
	};
}
