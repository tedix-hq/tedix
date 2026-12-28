/** Active-member and funding readers for historical exposure decisions. */
import { isMemberSubject, memberWithSubject } from "../member-subject";
import { and, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { organizationMembers as members } from "../../schema-pg/tables/access";
import {
	billingAccounts as accounts,
	billingPlanVersions as plans,
} from "../../schema-pg/tables/billing";

export async function getHistoricalBillingMember(
	db: DbQueryClient,
	organizationId: string,
	subject: string,
) {
	const [row] = await db
		.select(memberWithSubject)
		.from(members)
		.where(
			and(
				eq(members.organizationId, organizationId),
				isMemberSubject(members.userId, subject),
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
