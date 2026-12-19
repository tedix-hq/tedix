import { eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	workspaceDeletionReceipts as receipts,
	organizationStorageReceipts as storageReceipts,
	type OrganizationStorageSource,
} from "../../schema/deletion-inventory";

export async function readWorkspaceDeletionReceipts(
	db: DbQueryClient,
	organizationId: string,
) {
	return db
		.select()
		.from(receipts)
		.where(eq(receipts.organizationId, organizationId));
}

export async function recordWorkspaceDeletionReceipt(
	db: DbQueryClient,
	receipt: typeof receipts.$inferInsert,
) {
	await db.insert(receipts).values(receipt).onConflictDoNothing();
}

export async function readOrganizationStorageReceipts(
	db: DbQueryClient,
	organizationId: string,
) {
	return db
		.select()
		.from(storageReceipts)
		.where(eq(storageReceipts.organizationId, organizationId));
}

export async function recordOrganizationStorageReceipt(
	db: DbQueryClient,
	organizationId: string,
	source: OrganizationStorageSource,
	target: string,
) {
	await db
		.insert(storageReceipts)
		.values({
			organizationId,
			source,
			target,
			completedAt: new Date().toISOString(),
		})
		.onConflictDoNothing();
}
