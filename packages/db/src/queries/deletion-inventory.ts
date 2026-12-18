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

/**
 * A write or KV read reuses one primary fence check for at most this long.
 * The primary sits a long round trip away and queues reads behind writes, so
 * active isolates refresh the check in the background instead of on requests.
 * Platform D1 stalls for up to 30 s at a time, so checks stay rare: about one
 * per organization per hour, shared across isolates through KV.
 */
export const ORGANIZATION_STORAGE_FENCE_TTL_MS = 7_200_000;
const FENCE_REFRESH_AFTER_MS = 3_600_000;
const FENCE_REFRESH_RETRY_MS = 30_000;
/** Only writes still running after this long hold a ledger row for the purge to wait on. */
const LONG_WRITE_MS = 30_000;
/**
 * The purge starts cleanup this long after its fence. Writes admitted from an
 * isolate's fence check either finish within it or registered a ledger row.
 */
export const ORGANIZATION_STORAGE_WRITE_GRACE_MS = 7_320_000;
const MAX_FENCE_ENTRIES = 1_024;
type FenceCheck = { deadline: number; refreshAt: number };
// Sessions are request-scoped; share only plain state per stable D1 binding.
const fenceChecks = new WeakMap<object, Map<string, FenceCheck>>();
/** KV that holds only the start time of another isolate's passing primary check. */
export interface OrganizationStorageFenceShare {
	get(key: string): Promise<string | null>;
	put(
		key: string,
		value: string,
		options: { expiration: number },
	): Promise<unknown>;
}
const fenceShares = new WeakMap<object, OrganizationStorageFenceShare>();
/** Another Worker's fence deadline for the same D1 ledger (0 once fenced). */
export type OrganizationStorageFenceSource = (
	organizationId: string,
) => Promise<number>;
const fenceSources = new WeakMap<object, OrganizationStorageFenceSource>();
// Concurrent callers in one isolate wait on one check per organization.
const fenceReads = new WeakMap<object, Map<string, Promise<number>>>();
const FENCE_SHARE_PREFIX = "organization-storage-fence:v1:";
const FENCE_REFRESH_JITTER_MS = 600_000;

/**
 * Lets new isolates on this D1 binding reuse a passing check another isolate
 * made, instead of each waiting on the primary. A copy carries the original
 * pre-query anchor, so a stale or late copy only shortens reuse.
 */
export function shareOrganizationStorageFenceChecks(
	db: DbQueryClient,
	kv: OrganizationStorageFenceShare,
) {
	fenceShares.set(getD1BindingKey(db.$client), kv);
}

/**
 * Lets Workers without the fence-share KV adopt the deadline a Worker with it
 * holds, instead of waiting on the primary. The deadline keeps the original
 * pre-query anchor. A failed call falls back to the primary.
 */
export function delegateOrganizationStorageFenceChecks(
	db: DbQueryClient,
	source: OrganizationStorageFenceSource,
) {
	fenceSources.set(getD1BindingKey(db.$client), source);
}

async function readSharedFenceCheck(
	kv: OrganizationStorageFenceShare,
	organizationId: string,
) {
	const stored = await kv
		.get(FENCE_SHARE_PREFIX + organizationId)
		.catch(() => null);
	const checkedAt = stored ? Number(JSON.parse(stored)?.checkedAt) : NaN;
	const now = Date.now();
	// Adopt only checks young enough that this isolate would not refresh them yet.
	return Number.isFinite(checkedAt) &&
		checkedAt <= now &&
		checkedAt + FENCE_REFRESH_AFTER_MS > now
		? checkedAt
		: undefined;
}

function organizationStorageFenceChecks(db: DbQueryClient) {
	const key = getD1BindingKey(db.$client);
	let checks = fenceChecks.get(key);
	if (!checks) {
		checks = new Map();
		fenceChecks.set(key, checks);
	}
	return checks;
}

function checkOrganizationStorageFence(
	db: DbQueryClient,
	checks: Map<string, FenceCheck>,
	organizationId: string,
) {
	const binding = getD1BindingKey(db.$client);
	let reads = fenceReads.get(binding);
	if (!reads) {
		reads = new Map();
		fenceReads.set(binding, reads);
	}
	let read = reads.get(organizationId);
	if (!read) {
		read = runOrganizationStorageFenceCheck(db, checks, organizationId);
		reads.set(organizationId, read);
		void read.finally(() => reads.delete(organizationId)).catch(() => {});
	}
	return read;
}

async function delegatedFenceDeadline(
	source: OrganizationStorageFenceSource | undefined,
	organizationId: string,
) {
	if (!source) return;
	const deadline = await source(organizationId).catch(() => undefined);
	const now = Date.now();
	// Adopt only a deadline this isolate could have reached itself.
	return typeof deadline === "number" &&
		Number.isFinite(deadline) &&
		(deadline === 0 ||
			(deadline > now && deadline <= now + ORGANIZATION_STORAGE_FENCE_TTL_MS))
		? deadline
		: undefined;
}

async function runOrganizationStorageFenceCheck(
	db: DbQueryClient,
	checks: Map<string, FenceCheck>,
	organizationId: string,
) {
	const binding = getD1BindingKey(db.$client);
	const delegated = await delegatedFenceDeadline(
		fenceSources.get(binding),
		organizationId,
	);
	if (delegated !== undefined)
		return recordFenceCheck(
			checks,
			organizationId,
			delegated,
			delegated === 0
				? Date.now()
				: delegated - ORGANIZATION_STORAGE_FENCE_TTL_MS,
		);
	const share = fenceShares.get(binding);
	const shared = share
		? await readSharedFenceCheck(share, organizationId).catch(() => undefined)
		: undefined;
	// Anchor before the query so a delayed result cannot extend reuse.
	const observedAt = shared ?? Date.now();
	const deleted =
		shared === undefined &&
		(await isOrganizationStorageDeleted(db, organizationId));
	const deadline =
		deleted || checks.get(organizationId)?.deadline === 0
			? 0
			: observedAt + ORGANIZATION_STORAGE_FENCE_TTL_MS;
	if (share && shared === undefined && deadline !== 0)
		void share
			.put(
				FENCE_SHARE_PREFIX + organizationId,
				JSON.stringify({ checkedAt: observedAt }),
				{ expiration: Math.ceil(deadline / 1000) },
			)
			.catch(() => {});
	return recordFenceCheck(checks, organizationId, deadline, observedAt);
}

function recordFenceCheck(
	checks: Map<string, FenceCheck>,
	organizationId: string,
	checkedDeadline: number,
	observedAt: number,
) {
	const deadline =
		checks.get(organizationId)?.deadline === 0 ? 0 : checkedDeadline;
	checks.delete(organizationId);
	checks.set(organizationId, {
		deadline,
		// Spread refreshes so isolates holding one shared check do not all query at once.
		refreshAt:
			observedAt +
			FENCE_REFRESH_AFTER_MS +
			Math.random() * FENCE_REFRESH_JITTER_MS,
	});
	if (checks.size > MAX_FENCE_ENTRIES) {
		const oldest = checks.keys().next();
		if (!oldest.done) checks.delete(oldest.value);
	}
	return deadline;
}

/**
 * The isolate's still-valid fence deadline (0 once fenced), or undefined when
 * the caller must wait for a primary check. An aging check is refreshed in a
 * detached query; later requests read only its result, never its I/O.
 */
export function readOrganizationStorageFence(
	db: DbQueryClient,
	organizationId: string,
): number | undefined {
	const checks = organizationStorageFenceChecks(db);
	const check = checks.get(organizationId);
	const now = Date.now();
	if (!check || (check.deadline !== 0 && check.deadline <= now)) return;
	if (check.deadline !== 0 && check.refreshAt <= now) {
		check.refreshAt = now + FENCE_REFRESH_RETRY_MS;
		void checkOrganizationStorageFence(db, checks, organizationId).catch(
			() => {},
		);
	}
	return check.deadline;
}

/** Time until which organization storage admits; 0 once the purge fenced it. */
export async function organizationStorageFenceDeadline(
	db: DbQueryClient,
	organizationId: string,
) {
	return (
		readOrganizationStorageFence(db, organizationId) ??
		checkOrganizationStorageFence(
			db,
			organizationStorageFenceChecks(db),
			organizationId,
		)
	);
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
	const deadline = await organizationStorageFenceDeadline(db, organizationId);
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

export async function registerIdentityRoutingCacheKeys(
	db: DbQueryClient,
	organizationIds: readonly string[],
	key: string,
	expiresAt: string,
) {
	// Three parameters per row plus two for the upsert, below D1's limit of 100.
	const batchSize = 32;
	for (let offset = 0; offset < organizationIds.length; offset += batchSize) {
		await db
			.insert(cacheKeys)
			.values(
				organizationIds
					.slice(offset, offset + batchSize)
					.map((organizationId) => ({ organizationId, key, expiresAt })),
			)
			.onConflictDoUpdate({
				target: [cacheKeys.organizationId, cacheKeys.key],
				set: { expiresAt },
				setWhere: lt(cacheKeys.expiresAt, expiresAt),
			});
	}
}

/** Reuse durable registrations after the Worker or coordinator restarts. */
export function createIdentityRoutingCacheKeyRegistrar(db: DbQueryClient) {
	// Each coordinator shard admits one optional fill at a time. Never queue
	// more D1 operations on behalf of callers that already have a source result.
	let active = false;
	return async (
		organizationIds: readonly string[],
		key: string,
		minimumExpiry: number,
		leaseExpiry: number,
	): Promise<number> => {
		if (active) return 0;
		active = true;
		try {
			let confirmedExpiry = leaseExpiry;
			const batchSize = 32;
			for (
				let offset = 0;
				offset < organizationIds.length;
				offset += batchSize
			) {
				const owners = organizationIds.slice(offset, offset + batchSize);
				const existing = new Map(
					(
						await db
							.select({
								owner: cacheKeys.organizationId,
								expiry: cacheKeys.expiresAt,
							})
							// Drive the join from the bounded input list. D1 can choose
							// a directory scan for an IN list at the full batch size.
							.from(
								sql`json_each(${JSON.stringify(owners)}) as requested_owners`,
							)
							.crossJoin(cacheKeys)
							.where(
								and(
									eq(cacheKeys.key, key),
									eq(cacheKeys.organizationId, sql`requested_owners.value`),
								),
							)
					).map(({ owner, expiry }) => [owner, Date.parse(expiry)]),
				);
				const renew = owners.filter((owner) => {
					const expiry = existing.get(owner);
					if (
						expiry === undefined ||
						!Number.isFinite(expiry) ||
						expiry < minimumExpiry
					)
						return true;
					confirmedExpiry = Math.min(confirmedExpiry, expiry);
					return false;
				});
				await registerIdentityRoutingCacheKeys(
					db,
					renew,
					key,
					new Date(leaseExpiry).toISOString(),
				);
			}
			return confirmedExpiry;
		} finally {
			active = false;
		}
	};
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
