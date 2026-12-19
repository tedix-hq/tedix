import { and, eq, gt, isNull } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { tenantProviderIdentityPreparations as d1TenantProviderIdentityPreparations } from "../../schema/tenant-tool-policy";

export async function createProviderIdentityPreparation(
	db: DbQueryClient,
	row: typeof d1TenantProviderIdentityPreparations.$inferInsert,
) {
	const tenantProviderIdentityPreparations = coreTable(
		db,
		d1TenantProviderIdentityPreparations,
	);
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
	const tenantProviderIdentityPreparations = coreTable(
		db,
		d1TenantProviderIdentityPreparations,
	);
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
