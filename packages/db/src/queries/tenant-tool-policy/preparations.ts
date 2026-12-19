import { and, eq, gt, isNull } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { tenantToolPolicyPreparations as d1TenantToolPolicyPreparations } from "../../schema/tenant-tool-policy";

export async function createTenantToolPolicyPreparation(
	db: DbQueryClient,
	row: typeof d1TenantToolPolicyPreparations.$inferInsert,
) {
	const tenantToolPolicyPreparations = coreTable(
		db,
		d1TenantToolPolicyPreparations,
	);
	const [created] = await db
		.insert(tenantToolPolicyPreparations)
		.values(row)
		.returning();
	if (!created) throw new Error("Policy preparation was not recorded");
	return created;
}

/** Atomic one-use receipt, bound to the owner and the descriptor they reviewed. */
export async function consumeTenantToolPolicyPreparation(
	db: DbQueryClient,
	input: {
		id: string;
		organizationId: string;
		ownerId: string;
		descriptorDigest: string;
		now: string;
	},
) {
	const tenantToolPolicyPreparations = coreTable(
		db,
		d1TenantToolPolicyPreparations,
	);
	const [row] = await db
		.update(tenantToolPolicyPreparations)
		.set({ consumedAt: input.now })
		.where(
			and(
				eq(tenantToolPolicyPreparations.id, input.id),
				eq(tenantToolPolicyPreparations.organizationId, input.organizationId),
				eq(tenantToolPolicyPreparations.ownerId, input.ownerId),
				eq(
					tenantToolPolicyPreparations.descriptorDigest,
					input.descriptorDigest,
				),
				isNull(tenantToolPolicyPreparations.consumedAt),
				gt(tenantToolPolicyPreparations.expiresAt, input.now),
			),
		)
		.returning();
	return row;
}
