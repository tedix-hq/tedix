import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	billingProviderUsage,
	billingUsageQuarantines,
} from "../schema-pg/tables/billing";
import { tediCallCosts } from "../schema-pg/tables/tedis";
import type { TediCallCost } from "../schema/tedi-usage";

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
