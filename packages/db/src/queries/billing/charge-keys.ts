import { eq, or } from "drizzle-orm";
import { billingUsageCharges } from "../../schema-pg/tables/billing";
import type { DbQueryClient } from "../../query-client";
import { type BillingUsageCharge } from "../../schema/billing-usage";

type FindExistingBillingUsageChargeParams = {
	id: string;
	reservationId?: string | null;
	gatewayLogId?: string | null;
	providerUsageId?: string | null;
};

function usageDuplicatePredicate(input: FindExistingBillingUsageChargeParams) {
	const predicates = [eq(billingUsageCharges.id, input.id)];
	if (input.reservationId)
		predicates.push(eq(billingUsageCharges.reservationId, input.reservationId));
	if (input.gatewayLogId) {
		predicates.push(eq(billingUsageCharges.gatewayLogId, input.gatewayLogId));
	}
	if (input.providerUsageId) {
		predicates.push(
			eq(billingUsageCharges.providerUsageId, input.providerUsageId),
		);
	}
	return or(...predicates);
}

export async function findExistingBillingUsageCharge(
	db: DbQueryClient,
	input: FindExistingBillingUsageChargeParams,
): Promise<BillingUsageCharge | null> {
	const [existing] = await db
		.select()
		.from(billingUsageCharges)
		.where(usageDuplicatePredicate(input))
		.limit(1);
	return existing ?? null;
}
