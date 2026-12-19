import { and, eq } from "drizzle-orm";
import type {
	DeletionInventoryOwner,
	DeletionInventorySourceResult,
} from "@tedix/api-contract/schemas/deletion-inventory";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { skillRuns } from "../../schema/cognitive";
import { deletionInventorySources } from "../../schema/deletion-inventory";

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
	const sources = coreTable(db, deletionInventorySources);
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
	const sources = coreTable(db, deletionInventorySources);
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

export async function listOrganizationDeletionSkillRuns(
	db: DbQueryClient,
	organizationId: string,
) {
	const runs = coreTable(db, skillRuns);
	return db
		.select({ id: runs.id })
		.from(runs)
		.where(eq(runs.organizationId, organizationId));
}
