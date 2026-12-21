import type { BillingMeterId } from "@tedix/api-contract/utils/billing-meters";
import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { billingCreditConsumptions as schemaBillingCreditConsumptions } from "../../schema/billing-credits";

/** The credit kind a meter's charges post as. */
export const METER_CREDIT_KIND = {
	tool_runs: "code_run",
	background_work: "service",
	storage: "service",
} as const;

function meterChargePredicate(
	consumptions: ReturnType<
		typeof coreTable<typeof schemaBillingCreditConsumptions>
	>,
	meter: BillingMeterId,
) {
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

function meterChargedCreditsQuery(
	db: DbClient,
	input: { organizationId: string; periodStart: string; meter: BillingMeterId },
) {
	const consumptions = coreTable(db, schemaBillingCreditConsumptions);
	return db
		.select({ total: sql<number>`COALESCE(SUM(${consumptions.credits}), 0)` })
		.from(consumptions)
		.where(
			and(
				eq(consumptions.organizationId, input.organizationId),
				eq(consumptions.periodStart, input.periodStart),
				meterChargePredicate(consumptions, input.meter),
			),
		);
}

/** Every meter's charged credits this period, read in one batch. */
export async function getChargedCreditsByMeter(
	db: DbClient,
	input: { organizationId: string; periodStart: string },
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
