import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	type BillingServiceCreditControl,
	type BillingServiceKey,
	billingServiceCreditControls as schemaBillingServiceCreditControls,
} from "../../schema/billing-service-credits";

export async function setBillingServiceCreditControls(
	db: DbClient,
	input: {
		organizationId: string;
		serviceKey: BillingServiceKey;
		enabled: boolean;
		monthlyCreditLimit?: number | null;
		perTediMonthlyLimit?: number | null;
		monthlyProviderCostLimitMicros?: number | null;
		updatedBy: string;
		metadata?: Record<string, JsonValue>;
		now: string;
	},
): Promise<BillingServiceCreditControl> {
	const billingServiceCreditControls = coreTable(
		db,
		schemaBillingServiceCreditControls,
	);
	for (const value of [
		input.monthlyCreditLimit,
		input.perTediMonthlyLimit,
		input.monthlyProviderCostLimitMicros,
	]) {
		if (value !== undefined && value !== null) {
			if (!Number.isSafeInteger(value) || value < 0) {
				throw new Error("Service credit limits must be non-negative integers");
			}
		}
	}
	const [row] = await db
		.insert(billingServiceCreditControls)
		.values({
			organizationId: input.organizationId,
			serviceKey: input.serviceKey,
			enabled: input.enabled,
			monthlyCreditLimit: input.monthlyCreditLimit ?? null,
			perTediMonthlyLimit: input.perTediMonthlyLimit ?? null,
			monthlyProviderCostLimitMicros:
				input.monthlyProviderCostLimitMicros ?? null,
			updatedBy: input.updatedBy,
			metadata: input.metadata ?? {},
			createdAt: input.now,
			updatedAt: input.now,
		})
		.onConflictDoUpdate({
			target: [
				billingServiceCreditControls.organizationId,
				billingServiceCreditControls.serviceKey,
			],
			set: {
				enabled: input.enabled,
				monthlyCreditLimit: input.monthlyCreditLimit ?? null,
				perTediMonthlyLimit: input.perTediMonthlyLimit ?? null,
				monthlyProviderCostLimitMicros:
					input.monthlyProviderCostLimitMicros ?? null,
				updatedBy: input.updatedBy,
				metadata: input.metadata ?? {},
				updatedAt: input.now,
			},
		})
		.returning();
	if (!row) throw new Error("Failed to set service credit controls");
	return row;
}
