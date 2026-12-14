import { and, eq, lt, sql } from "drizzle-orm";
import type {
	DeletionInventoryOwner,
	DeletionInventorySourceResult,
} from "@tedix/api-contract/schemas/deletion-inventory";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import { getD1BindingKey } from "../slow-query";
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

/** A write or KV read reuses one primary fence check for at most this long. */
export const ORGANIZATION_STORAGE_FENCE_TTL_MS = 60_000;
/** Only writes still running after this long hold a ledger row for the purge to wait on. */
const LONG_WRITE_MS = 30_000;
/**
 * The purge starts cleanup this long after its fence. Writes admitted from an
 * isolate's fence check either finish within it or registered a ledger row.
 */
export const ORGANIZATION_STORAGE_WRITE_GRACE_MS = 180_000;
const MAX_FENCE_ENTRIES = 1_024;
// Sessions are request-scoped; share only plain deadlines per stable D1 binding.
const fenceDeadlines = new WeakMap<object, Map<string, number>>();

/** Organization id to the time a "not deleted" check stops admitting; 0 once fenced. */
export function organizationStorageFenceDeadlines(db: DbQueryClient) {
	const key = getD1BindingKey(db.$client);
	let deadlines = fenceDeadlines.get(key);
	if (!deadlines) {
		deadlines = new Map();
		fenceDeadlines.set(key, deadlines);
	}
	return deadlines;
}

/** observedAt must be taken before the query so a delayed result cannot extend reuse. */
export function rememberOrganizationStorageFence(
	deadlines: Map<string, number>,
	organizationId: string,
	observedAt: number,
	deleted: boolean,
) {
	const deadline =
		deleted || deadlines.get(organizationId) === 0
			? 0
			: observedAt + ORGANIZATION_STORAGE_FENCE_TTL_MS;
	deadlines.delete(organizationId);
	deadlines.set(organizationId, deadline);
	if (deadlines.size > MAX_FENCE_ENTRIES) {
		const oldest = deadlines.keys().next();
		if (!oldest.done) deadlines.delete(oldest.value);
	}
	return deadline;
}

/**
 * Admits from the isolate's fence check and keeps short writes off the primary.
 * The purge's grace covers the check's reuse window and short writes.
 */
export async function withOrganizationStorageWrite<T>(
	db: DbQueryClient,
	organizationId: string,
	source: OrganizationStorageSource,
	write: () => Promise<T>,
): Promise<T> {
	const deadlines = organizationStorageFenceDeadlines(db);
	let deadline = deadlines.get(organizationId);
	if (deadline === undefined || (deadline !== 0 && deadline <= Date.now())) {
		const observedAt = Date.now();
		const deleted = await isOrganizationStorageDeleted(db, organizationId);
		deadline = rememberOrganizationStorageFence(
			deadlines,
			organizationId,
			observedAt,
			deleted,
		);
	}
	if (deadline === 0) throw new Error("Organization storage has been purged");
	if (deadline <= Date.now())
		throw new Error(
			"Organization storage fence check expired; retry the write",
		);
	const pending = Promise.resolve().then(write);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const outlived = await Promise.race([
		pending.then(
			() => false,
			() => false,
		),
		new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(true), LONG_WRITE_MS);
		}),
	]);
	clearTimeout(timer);
	if (!outlived) return pending;
	// Registered inside the grace, so the purge's drain check sees it.
	const id = crypto.randomUUID();
	await db.insert(writes).values({ id, organizationId, source });
	try {
		return await pending;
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
