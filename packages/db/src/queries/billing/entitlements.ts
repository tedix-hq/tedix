/** Billing entitlement readers: an organization's account with its plan. */

import type { DbClient } from "../../client";
import type { BillingAccount, BillingPlanVersion } from "../../schema/billing";

export interface BillingEntitlement {
	account: BillingAccount;
	plan: BillingPlanVersion;
}

export async function getBillingEntitlement(
	db: DbClient,
	organizationId: string,
): Promise<BillingEntitlement | null> {
	const row = await db.query.billingAccounts.findFirst({
		where: { organizationId },
		with: { planVersion: true },
	});
	if (!row?.planVersion) return null;

	const { planVersion, ...account } = row;
	return { account, plan: planVersion };
}

export async function getBillingEntitlementByStripeCustomerId(
	db: DbClient,
	stripeCustomerId: string,
	stripeEnvironment: "test" | "live",
): Promise<BillingEntitlement | null> {
	const row = await db.query.billingAccounts.findFirst({
		where: { stripeCustomerId, stripeEnvironment },
		with: { planVersion: true },
	});
	if (!row?.planVersion) return null;

	const { planVersion, ...account } = row;
	return { account, plan: planVersion };
}
