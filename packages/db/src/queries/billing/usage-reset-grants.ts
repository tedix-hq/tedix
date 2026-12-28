/**
 * Usage reset grants: resets a Tedix platform admin gives an organization,
 * each with an expiry. Using one runs `resetOrganizationCreditUsage` with
 * `useGrant`, which claims the grant in the same batch.
 */

import { and, desc, eq, gte, or } from "drizzle-orm";
import type { DbClient } from "../../client";
import { billingUsageResetGrants } from "../../schema-pg/tables/billing";

export type UsageResetGrantRow = typeof billingUsageResetGrants.$inferSelect;

export async function insertUsageResetGrant(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		grantedBy: string;
		grantedAt: string;
		expiresAt: string;
		reason: string | null;
	},
): Promise<void> {
	const grants = billingUsageResetGrants;
	await db.insert(grants).values(input).onConflictDoNothing({
		target: grants.id,
	});
}

/** Grants that are still usable or changed on or after `since`, newest first. */
export async function listUsageResetGrants(
	db: DbClient,
	input: { organizationId: string; since: string },
): Promise<UsageResetGrantRow[]> {
	const grants = billingUsageResetGrants;
	return db
		.select()
		.from(grants)
		.where(
			and(
				eq(grants.organizationId, input.organizationId),
				or(
					gte(grants.expiresAt, input.since),
					gte(grants.grantedAt, input.since),
					gte(grants.usedAt, input.since),
				),
			),
		)
		.orderBy(desc(grants.grantedAt), desc(grants.id))
		.limit(200);
}
