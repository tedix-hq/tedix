import { eq } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	workspaceDeletionReceipts,
	organizationStorageReceipts,
	type OrganizationStorageSource,
} from "../../schema/deletion-inventory";

export async function readWorkspaceDeletionReceipts(
	db: DbQueryClient,
	organizationId: string,
) {
	const receipts = coreTable(db, workspaceDeletionReceipts);
	return db
		.select()
		.from(receipts)
		.where(eq(receipts.organizationId, organizationId));
}

export async function recordWorkspaceDeletionReceipt(
	db: DbQueryClient,
	receipt: typeof workspaceDeletionReceipts.$inferInsert,
) {
	await db
		.insert(coreTable(db, workspaceDeletionReceipts))
		.values(receipt)
		.onConflictDoNothing();
}

export async function readOrganizationStorageReceipts(
	db: DbQueryClient,
	organizationId: string,
) {
	const storageReceipts = coreTable(db, organizationStorageReceipts);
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
		.insert(coreTable(db, organizationStorageReceipts))
		.values({
			organizationId,
			source,
			target,
			completedAt: new Date().toISOString(),
		})
		.onConflictDoNothing();
}
