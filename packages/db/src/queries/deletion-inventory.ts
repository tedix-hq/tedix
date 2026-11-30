import { and, eq } from "drizzle-orm";
import type {
	DeletionInventoryOwner,
	DeletionInventorySourceResult,
} from "@tedix/api-contract/schemas/deletion-inventory";
import type { DbQueryClient } from "../query-client";
import {
	deletionInventorySources as sources,
	workspaceDeletionReceipts as receipts,
} from "../schema/deletion-inventory";

interface InventoryOperation {
	owner: DeletionInventoryOwner;
	operationId: string;
	version: 1;
}

function operationKey({ owner, operationId, version }: InventoryOperation) {
	return {
		organizationId: owner.organizationId,
		ownerKind: owner.kind,
		ownerId: owner.kind === "tedi" ? owner.tediId : owner.organizationId,
		operationId,
		version,
	};
}

export async function readDeletionInventorySources(
	db: DbQueryClient,
	operation: InventoryOperation,
) {
	const key = operationKey(operation);
	const rows = await db
		.select({ result: sources.result })
		.from(sources)
		.where(
			and(
				eq(sources.organizationId, key.organizationId),
				eq(sources.ownerKind, key.ownerKind),
				eq(sources.ownerId, key.ownerId),
				eq(sources.operationId, key.operationId),
				eq(sources.version, key.version),
			),
		);
	return rows.map(({ result }) => result);
}

export async function recordDeletionInventorySource(
	db: DbQueryClient,
	operation: InventoryOperation,
	result: DeletionInventorySourceResult,
) {
	await db
		.insert(sources)
		.values({
			...operationKey(operation),
			source: result.source,
			status: result.status,
			result,
		})
		.onConflictDoUpdate({
			target: [
				sources.organizationId,
				sources.ownerKind,
				sources.ownerId,
				sources.operationId,
				sources.version,
				sources.source,
			],
			set: { status: result.status, result },
			setWhere: eq(sources.status, "retryable"),
		});
}

export async function readWorkspaceDeletionReceipts(
	db: DbQueryClient,
	organizationId: string,
) {
	return db
		.select({ workspaceId: receipts.workspaceId })
		.from(receipts)
		.where(eq(receipts.organizationId, organizationId));
}

export async function recordWorkspaceDeletionReceipt(
	db: DbQueryClient,
	receipt: typeof receipts.$inferInsert,
) {
	await db.insert(receipts).values(receipt).onConflictDoNothing();
}
