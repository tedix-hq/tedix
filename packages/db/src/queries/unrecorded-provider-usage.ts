import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	billingProviderUsage,
	billingUsageQuarantines,
} from "../schema/billing-usage";
import { type TediCallCost, tediCallCosts } from "../schema/tedi-usage";

export async function listUnrecordedProviderUsageCalls(
	db: DbClient,
	limit: number,
): Promise<TediCallCost[]> {
	const rows = await db
		.select({ call: tediCallCosts })
		.from(tediCallCosts)
		.leftJoin(
			billingProviderUsage,
			eq(billingProviderUsage.gatewayLogId, tediCallCosts.gatewayLogId),
		)
		.leftJoin(
			billingUsageQuarantines,
			eq(billingUsageQuarantines.gatewayLogId, tediCallCosts.gatewayLogId),
		)
		.where(
			and(
				eq(tediCallCosts.success, true),
				isNotNull(tediCallCosts.usageKind),
				isNotNull(tediCallCosts.usageUnit),
				isNotNull(tediCallCosts.usageQuantity),
				isNull(billingProviderUsage.id),
				isNull(billingUsageQuarantines.id),
			),
		)
		.orderBy(asc(tediCallCosts.snapshotAt), asc(tediCallCosts.gatewayLogId))
		.limit(limit);
	return rows.map(({ call }) => call);
}
