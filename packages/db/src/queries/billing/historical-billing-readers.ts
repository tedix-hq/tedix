/** Active-member and funding readers for historical exposure decisions. */
import { and, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	billingAccounts as schemaBillingAccounts,
	billingPlanVersions as schemaBillingPlanVersions,
} from "../../schema/billing";
import { organizationMembers as schemaOrganizationMembers } from "../../schema/organization-members";

export async function getHistoricalBillingMember(
	db: DbQueryClient,
	organizationId: string,
	subject: string,
) {
	const members = coreTable(db, schemaOrganizationMembers);
	const [row] = await db
		.select()
		.from(members)
		.where(
			and(
				eq(members.organizationId, organizationId),
				eq(members.descopeUserId, subject),
				eq(members.status, "active"),
			),
		)
		.limit(1);
	return row ?? null;
}
export async function getHistoricalFunding(
	db: DbQueryClient,
	organizationId: string,
) {
	const accounts = coreTable(db, schemaBillingAccounts);
	const plans = coreTable(db, schemaBillingPlanVersions);
	const [account] = await db
		.select()
		.from(accounts)
		.where(eq(accounts.organizationId, organizationId))
		.limit(1);
	if (!account) return null;
	const [plan] = await db
		.select()
		.from(plans)
		.where(eq(plans.id, account.planVersionId))
		.limit(1);
	return plan ? { account, plan } : null;
}
