import { eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { type OrganizationStorageSource } from "../../schema/deletion-inventory";
import { organizationStorageReceipts } from "../../schema-pg/tables/organizations";
import { workspaceDeletionReceipts } from "../../schema-pg/tables/workspaces";

export async function readWorkspaceDeletionReceipts(
	db: DbQueryClient,
	organizationId: string,
) {
	return db
		.select()
		.from(workspaceDeletionReceipts)
		.where(eq(workspaceDeletionReceipts.organizationId, organizationId));
}

export async function recordWorkspaceDeletionReceipt(
	db: DbQueryClient,
	receipt: typeof workspaceDeletionReceipts.$inferInsert,
) {
	await db
		.insert(workspaceDeletionReceipts)
		.values(receipt)
		.onConflictDoNothing();
}

export async function readOrganizationStorageReceipts(
	db: DbQueryClient,
	organizationId: string,
) {
	return db
		.select()
		.from(organizationStorageReceipts)
		.where(eq(organizationStorageReceipts.organizationId, organizationId));
}

export async function recordOrganizationStorageReceipt(
	db: DbQueryClient,
	organizationId: string,
	source: OrganizationStorageSource,
	target: string,
) {
	await db
		.insert(organizationStorageReceipts)
		.values({
			organizationId,
			source,
			target,
			completedAt: new Date().toISOString(),
		})
		.onConflictDoNothing();
}
