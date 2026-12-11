import { and, eq, lt, notExists, sql } from "drizzle-orm";
import type {
	DeletionInventoryOwner,
	DeletionInventorySourceResult,
} from "@tedix/api-contract/schemas/deletion-inventory";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import { skillRuns } from "../schema/cognitive";
import {
	deletionInventorySources as sources,
	workspaceDeletionReceipts as receipts,
	organizationStorageDeletions as deletions,
	organizationStorageWrites as writes,
	organizationStorageReceipts as storageReceipts,
	identityRoutingCacheKeys as cacheKeys,
	type OrganizationStorageSource,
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

export async function beginOrganizationStorageDeletion(
	db: DbQueryClient,
	organizationId: string,
) {
	await db
		.insert(deletions)
		.values({
			organizationId,
			operationId: crypto.randomUUID(),
			// Start the purge grace when D1 fences writes, even if admission queued.
			startedAt: sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
		})
		.onConflictDoNothing();
	return (
		await db
			.select()
			.from(deletions)
			.where(eq(deletions.organizationId, organizationId))
	)[0]!;
}

export async function isOrganizationStorageDeleted(
	db: DbQueryClient,
	organizationId: string,
) {
	return (
		(
			await db
				.select({ id: deletions.organizationId })
				.from(deletions)
				.where(eq(deletions.organizationId, organizationId))
				.limit(1)
		).length > 0
	);
}

/** Admission and the fence race in one primary statement, never a read followed by an insert. */
export async function withOrganizationStorageWrite<T>(
	db: DbQueryClient,
	organizationId: string,
	source: OrganizationStorageSource,
	write: () => Promise<T>,
): Promise<T> {
	const id = crypto.randomUUID();
	const admitted = await db
		.insert(writes)
		.select(
			db
				.select({
					id: sql<string>`${id}`.as("id"),
					organizationId: sql<string>`${organizationId}`.as("organization_id"),
					source: sql<OrganizationStorageSource>`${source}`.as("source"),
				})
				.from(sql`(select 1) as storage_admission`)
				.where(
					notExists(
						db
							.select({ id: deletions.organizationId })
							.from(deletions)
							.where(eq(deletions.organizationId, organizationId)),
					),
				),
		)
		.returning({ id: writes.id });
	if (!admitted.length) throw new Error("Organization storage has been purged");
	try {
		return await write();
	} finally {
		await db.delete(writes).where(eq(writes.id, id));
	}
}

export async function assertOrganizationStorageDrained(
	db: DbQueryClient,
	organizationId: string,
) {
	const active = await db
		.select({ id: writes.id })
		.from(writes)
		.where(eq(writes.organizationId, organizationId))
		.limit(1);
	if (active.length)
		throw new Error(
			"Organization storage writes are still in flight; retry cleanup",
		);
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

export async function registerIdentityRoutingCacheKey(
	db: DbQueryClient,
	organizationId: string,
	key: string,
	expiresAt: string,
) {
	await db
		.insert(cacheKeys)
		.values({ organizationId, key, expiresAt })
		.onConflictDoUpdate({
			target: [cacheKeys.organizationId, cacheKeys.key],
			set: { expiresAt },
			setWhere: lt(cacheKeys.expiresAt, expiresAt),
		});
}

/** The cache key directory lives on D1, even when core data is on Postgres. */
export async function pruneExpiredIdentityRoutingCacheKeys(
	db: DbQueryClient,
	scheduledTime: number,
) {
	// Allow for older writers whose KV TTL started after registration.
	const cutoff = new Date(scheduledTime - 60_000).toISOString();
	const result = await db
		.delete(cacheKeys)
		.where(sql`rowid IN (
		SELECT rowid FROM ${cacheKeys}
		WHERE ${cacheKeys.expiresAt} < ${cutoff}
		ORDER BY ${cacheKeys.expiresAt}
		LIMIT 1000
	)`)
		.run();
	return result.meta.changes;
}

export async function listIdentityRoutingCacheKeys(
	db: DbQueryClient,
	organizationId: string,
) {
	return db
		.select({ key: cacheKeys.key })
		.from(cacheKeys)
		.where(eq(cacheKeys.organizationId, organizationId));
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
