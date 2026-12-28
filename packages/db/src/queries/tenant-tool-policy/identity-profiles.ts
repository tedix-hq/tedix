import { and, desc, eq, isNull } from "drizzle-orm";
import { tenantProviderIdentityProfiles } from "../../schema-pg/tables/mcp";
import type { DbQueryClient } from "../../query-client";

export async function createProviderIdentityProfile(
	db: DbQueryClient,
	row: typeof tenantProviderIdentityProfiles.$inferInsert,
) {
	const [created] = await db
		.insert(tenantProviderIdentityProfiles)
		.values(row)
		.returning();
	if (!created) throw new Error("Identity profile was not recorded");
	return created;
}

export async function listProviderIdentityProfiles(
	db: DbQueryClient,
	organizationId: string,
) {
	return db
		.select()
		.from(tenantProviderIdentityProfiles)
		.where(eq(tenantProviderIdentityProfiles.organizationId, organizationId))
		.orderBy(desc(tenantProviderIdentityProfiles.createdAt))
		.limit(500);
}

export async function getProviderIdentityProfile(
	db: DbQueryClient,
	input: { organizationId: string; id: string },
) {
	const [row] = await db
		.select()
		.from(tenantProviderIdentityProfiles)
		.where(
			and(
				eq(tenantProviderIdentityProfiles.organizationId, input.organizationId),
				eq(tenantProviderIdentityProfiles.id, input.id),
			),
		)
		.limit(1);
	return row;
}

export async function revokeProviderIdentityProfile(
	db: DbQueryClient,
	input: { organizationId: string; id: string; now: string },
) {
	const [row] = await db
		.update(tenantProviderIdentityProfiles)
		.set({ revokedAt: input.now })
		.where(
			and(
				eq(tenantProviderIdentityProfiles.organizationId, input.organizationId),
				eq(tenantProviderIdentityProfiles.id, input.id),
				isNull(tenantProviderIdentityProfiles.revokedAt),
			),
		)
		.returning();
	return row;
}
