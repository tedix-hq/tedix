/** Active billing plan catalog lookups. */

import { and, desc, eq, lte } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	type BillingPlanVersion,
	billingPlanVersions as schemaBillingPlanVersions,
} from "../../schema/billing";

export async function getActiveBillingPlanByKey(
	db: DbClient,
	planKey: BillingPlanVersion["planKey"],
	now: string,
): Promise<BillingPlanVersion | null> {
	const billingPlanVersions = coreTable(db, schemaBillingPlanVersions);
	const [plan] = await db
		.select()
		.from(billingPlanVersions)
		.where(
			and(
				eq(billingPlanVersions.planKey, planKey),
				eq(billingPlanVersions.status, "active"),
				lte(billingPlanVersions.effectiveAt, now),
			),
		)
		.orderBy(desc(billingPlanVersions.version))
		.limit(1);
	return plan ?? null;
}

/**
 * The active plan version a Stripe plan price sells. A subscription keeps the
 * plan version written for its price's catalog version, so publishing a new
 * catalog does not move existing subscribers; without such a version it falls
 * back to the newest active version of the plan.
 */
export async function getActiveBillingPlanForStripeCatalog(
	db: DbClient,
	planKey: BillingPlanVersion["planKey"],
	stripeCatalogVersion: number,
	now: string,
): Promise<BillingPlanVersion | null> {
	const billingPlanVersions = coreTable(db, schemaBillingPlanVersions);
	const plans = await db
		.select()
		.from(billingPlanVersions)
		.where(
			and(
				eq(billingPlanVersions.planKey, planKey),
				eq(billingPlanVersions.status, "active"),
				lte(billingPlanVersions.effectiveAt, now),
			),
		)
		.orderBy(desc(billingPlanVersions.version))
		.limit(50);
	return (
		plans.find(
			(plan) => plan.metadata.stripeCatalogVersion === stripeCatalogVersion,
		) ??
		plans[0] ??
		null
	);
}

/** Resolve the active plan for `planKey` or throw with the key that missed. */
export async function requireActiveBillingPlan(
	db: DbClient,
	planKey: BillingPlanVersion["planKey"],
	now: string,
): Promise<BillingPlanVersion> {
	const plan = await getActiveBillingPlanByKey(db, planKey, now);
	if (!plan) {
		throw new Error(`Active billing plan not found: ${planKey}`);
	}
	return plan;
}
