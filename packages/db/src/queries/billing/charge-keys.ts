import { eq, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type BillingUsageCharge,
	billingUsageCharges as schemaBillingUsageCharges,
} from "../../schema/billing-usage";

type FindExistingBillingUsageChargeParams = {
	id: string;
	reservationId?: string | null;
	gatewayLogId?: string | null;
	providerUsageId?: string | null;
};

/** Postgres cannot infer the type of a null parameter used only in IS NOT NULL (42P18). */
export function chargeKeyParameter(
	db: DbQueryClient,
	value: string | null | undefined,
) {
	return coreStore(db) === "postgres"
		? sql`${value ?? null}::text`
		: sql`${value ?? null}`;
}

function usageDuplicatePredicate(
	billingUsageCharges: typeof schemaBillingUsageCharges,
	input: FindExistingBillingUsageChargeParams,
) {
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
	const billingUsageCharges = coreTable(db, schemaBillingUsageCharges);
	const [existing] = await db
		.select()
		.from(billingUsageCharges)
		.where(usageDuplicatePredicate(billingUsageCharges, input))
		.limit(1);
	return existing ?? null;
}
