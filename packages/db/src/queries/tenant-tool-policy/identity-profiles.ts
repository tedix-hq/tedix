import { and, desc, eq, isNull } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { tenantProviderIdentityProfiles as d1TenantProviderIdentityProfiles } from "../../schema/tenant-tool-policy";

export async function createProviderIdentityProfile(
	db: DbQueryClient,
	row: typeof d1TenantProviderIdentityProfiles.$inferInsert,
) {
	const tenantProviderIdentityProfiles = coreTable(
		db,
		d1TenantProviderIdentityProfiles,
	);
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
	const tenantProviderIdentityProfiles = coreTable(
		db,
		d1TenantProviderIdentityProfiles,
	);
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
	const tenantProviderIdentityProfiles = coreTable(
		db,
		d1TenantProviderIdentityProfiles,
	);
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
	const tenantProviderIdentityProfiles = coreTable(
		db,
		d1TenantProviderIdentityProfiles,
	);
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
