import { and, eq, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonParameter } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	DEFAULT_ORGANIZATION_FEATURES_BY_PLAN,
	type OrganizationFeaturePlanKey,
	type OrganizationFeatures,
	organizations as d1Organizations,
} from "../../schema/organizations";
import { getBillingEntitlement } from "../billing/entitlements";
import { getOrganizationById } from "./records";

export function buildApplyOrganizationPlanFeaturesStatement(
	db: DbQueryClient,
	id: string,
	tier: OrganizationFeaturePlanKey,
	now: string,
	guard?: SQL,
) {
	const organizations = coreTable(db, d1Organizations);
	return db
		.update(organizations)
		.set({
			// OS provisioning is an explicit lifecycle setting, not a plan
			// entitlement. Preserve it atomically so a Stripe plan update cannot
			// make an existing tenant hostname disappear.
			features:
				coreStore(db) === "postgres"
					? sql`${jsonParameter(db, DEFAULT_ORGANIZATION_FEATURES_BY_PLAN[tier])} || jsonb_build_object('os', ${organizations.features} -> 'os')`
					: sql`json_patch(${JSON.stringify(DEFAULT_ORGANIZATION_FEATURES_BY_PLAN[tier])}, json_object('os', json(${organizations.features} -> '$.os')))`,
			updatedAt: now,
		})
		.where(and(eq(organizations.id, id), guard));
}

/**
 * Get organization features
 * Returns the full features object with tier defaults merged
 *
 * @param db - Database client
 * @param id - Organization ID
 */
export async function getOrganizationFeatures(
	db: DbClient,
	id: string,
): Promise<OrganizationFeatures | null> {
	const org = await getOrganizationById(db, id);
	if (!org) return null;

	const entitlement = await getBillingEntitlement(db, id);
	if (!entitlement) return null;
	const tierDefaults =
		DEFAULT_ORGANIZATION_FEATURES_BY_PLAN[entitlement.plan.planKey];
	return {
		...tierDefaults,
		...org.features,
	};
}

/**
 * Check if organization can create more apps
 *
 * @param db - Database client
 * @param id - Organization ID
 */
export async function canCreateApp(
	db: DbClient,
	id: string,
): Promise<{ allowed: boolean; reason?: string }> {
	const org = await getOrganizationById(db, id);
	if (!org) {
		return { allowed: false, reason: "Organization not found" };
	}

	const entitlement = await getBillingEntitlement(db, id);
	if (!entitlement) {
		return { allowed: false, reason: "Billing account not found" };
	}

	if (!["active", "trial"].includes(entitlement.account.status)) {
		return {
			allowed: false,
			reason: `Subscription is ${entitlement.account.status}`,
		};
	}

	if (
		entitlement.account.status === "trial" &&
		new Date(entitlement.account.periodEnd) < new Date()
	) {
		return { allowed: false, reason: "Trial has expired" };
	}

	// Check app limit
	const features = await getOrganizationFeatures(db, id);
	const maxApps = features?.maxApps ?? 1;

	const currentCount = org.appsCount ?? 0;
	if (currentCount >= maxApps) {
		return {
			allowed: false,
			reason: `App limit reached (${currentCount}/${maxApps}). Upgrade to create more apps.`,
		};
	}

	return { allowed: true };
}
