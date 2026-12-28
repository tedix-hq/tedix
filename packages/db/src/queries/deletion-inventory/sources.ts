import { and, eq } from "drizzle-orm";
import type {
	DeletionInventoryOwner,
	DeletionInventorySourceResult,
} from "@tedix/api-contract/schemas/deletion-inventory";
import type { DbQueryClient } from "../../query-client";
import { deletionInventorySources } from "../../schema-pg/tables/organizations";
import { skillRuns } from "../../schema-pg/tables/skills";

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
		.select({ result: deletionInventorySources.result })
		.from(deletionInventorySources)
		.where(
			and(
				eq(deletionInventorySources.organizationId, key.organizationId),
				eq(deletionInventorySources.ownerKind, key.ownerKind),
				eq(deletionInventorySources.ownerId, key.ownerId),
				eq(deletionInventorySources.operationId, key.operationId),
				eq(deletionInventorySources.version, key.version),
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
		.insert(deletionInventorySources)
		.values({
			...operationKey(operation),
			source: result.source,
			status: result.status,
			result,
		})
		.onConflictDoUpdate({
			target: [
				deletionInventorySources.organizationId,
				deletionInventorySources.ownerKind,
				deletionInventorySources.ownerId,
				deletionInventorySources.operationId,
				deletionInventorySources.version,
				deletionInventorySources.source,
			],
			set: { status: result.status, result },
			setWhere: eq(deletionInventorySources.status, "retryable"),
		});
}

export async function listOrganizationDeletionSkillRuns(
	db: DbQueryClient,
	organizationId: string,
) {
	return db
		.select({ id: skillRuns.id })
		.from(skillRuns)
		.where(eq(skillRuns.organizationId, organizationId));
}
