/// <reference path="../../worker-configuration.d.ts" />
/**
 * Periodic settlement of the plan usage meters (tool runs, background work,
 * storage): each live billing account's cumulative overage is charged the
 * growth since the last tick.
 */

import type { DbClient } from "@tedix/db/client";
import {
	listBillingAccountsForMeterSettlement,
	settleOrgBillingMeters,
} from "@tedix/db/queries/billing/meters";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

export async function settleMeterAllowances(
	db: DbClient,
	now: string,
): Promise<{ organizations: number; chargedCredits: number }> {
	const accounts = await listBillingAccountsForMeterSettlement(db, now);
	let organizations = 0;
	let chargedCredits = 0;
	for (const { organizationId } of accounts) {
		try {
			const result = await settleOrgBillingMeters(db, {
				organizationId,
				now,
			});
			organizations++;
			chargedCredits += result.chargedCredits;
		} catch (error) {
			// One organization's settlement must not starve the rest; the next
			// tick retries it.
			console.warn({
				component: "api.meter-settlement",
				event: "org_meter_settlement_failed",
				organizationId,
				exception: safeExceptionTopology(error),
			});
		}
	}
	return { organizations, chargedCredits };
}
