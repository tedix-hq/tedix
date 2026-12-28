import { and, eq, isNotNull, isNull, ne, or } from "drizzle-orm";
import {
	billingUsageCharges,
	billingUsageQuarantines,
} from "../schema-pg/tables/billing";
import { tediCallCosts } from "../schema-pg/tables/tedis";

export function pendingGatewayCall() {
	return and(
		isNotNull(tediCallCosts.orgId),
		isNotNull(tediCallCosts.billingReservationId),
		// Organization-key calls bill zero credits with no reservation by design.
		or(isNull(tediCallCosts.provider), ne(tediCallCosts.provider, "tenant")),
		isNull(tediCallCosts.usageKind),
		eq(tediCallCosts.success, true),
		isNull(billingUsageCharges.id),
		isNull(billingUsageQuarantines.id),
	)!;
}
