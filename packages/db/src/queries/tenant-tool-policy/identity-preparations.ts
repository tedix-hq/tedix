import { and, eq, gt, isNull } from "drizzle-orm";
import { tenantProviderIdentityPreparations } from "../../schema-pg/tables/mcp";
import type { DbQueryClient } from "../../query-client";

export async function createProviderIdentityPreparation(
	db: DbQueryClient,
	row: typeof tenantProviderIdentityPreparations.$inferInsert,
) {
	const [created] = await db
		.insert(tenantProviderIdentityPreparations)
		.values(row)
		.returning();
	if (!created)
		throw new Error("Identity profile preparation was not recorded");
	return created;
}

export async function consumeProviderIdentityPreparation(
	db: DbQueryClient,
	input: {
		id: string;
		organizationId: string;
		ownerId: string;
		profileDigest: string;
		now: string;
	},
) {
	const [row] = await db
		.update(tenantProviderIdentityPreparations)
		.set({ consumedAt: input.now })
		.where(
			and(
				eq(tenantProviderIdentityPreparations.id, input.id),
				eq(
					tenantProviderIdentityPreparations.organizationId,
					input.organizationId,
				),
				eq(tenantProviderIdentityPreparations.ownerId, input.ownerId),
				eq(
					tenantProviderIdentityPreparations.profileDigest,
					input.profileDigest,
				),
				isNull(tenantProviderIdentityPreparations.consumedAt),
				gt(tenantProviderIdentityPreparations.expiresAt, input.now),
			),
		)
		.returning();
	return row;
}
