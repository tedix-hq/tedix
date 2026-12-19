import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { identityRoutingCacheKeys } from "../../schema/deletion-inventory";

export async function registerIdentityRoutingCacheKeys(
	db: DbQueryClient,
	organizationIds: readonly string[],
	key: string,
	expiresAt: string,
) {
	const cacheKeys = coreTable(db, identityRoutingCacheKeys);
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

/**
 * Reuse durable registrations after the Worker or coordinator restarts.
 * The ledger client is passed per call: a Postgres client lives for one scope.
 */
export function createIdentityRoutingCacheKeyRegistrar() {
	// Each coordinator shard admits one optional fill at a time. Never queue
	// more ledger operations on behalf of callers that already have a source result.
	let active = false;
	return async (
		db: DbQueryClient,
		organizationIds: readonly string[],
		key: string,
		minimumExpiry: number,
		leaseExpiry: number,
	): Promise<number> => {
		if (active) return 0;
		active = true;
		try {
			const cacheKeys = coreTable(db, identityRoutingCacheKeys);
			let confirmedExpiry = leaseExpiry;
			const batchSize = 32;
			for (
				let offset = 0;
				offset < organizationIds.length;
				offset += batchSize
			) {
				const owners = organizationIds.slice(offset, offset + batchSize);
				const columns = {
					owner: cacheKeys.organizationId,
					expiry: cacheKeys.expiresAt,
				};
				const rows =
					coreStore(db) === "postgres"
						? await db
								.select(columns)
								.from(cacheKeys)
								.where(
									and(
										eq(cacheKeys.key, key),
										inArray(cacheKeys.organizationId, owners),
									),
								)
						: await db
								.select(columns)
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
								);
				const existing = new Map(
					rows.map(({ owner, expiry }) => [owner, Date.parse(expiry)]),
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

/** The cache key directory sits on the deletion ledger's store (DELETION_LEDGER_STORE). */
export async function pruneExpiredIdentityRoutingCacheKeys(
	db: DbQueryClient,
	scheduledTime: number,
) {
	// Allow for older writers whose KV TTL started after registration.
	const cutoff = new Date(scheduledTime - 60_000).toISOString();
	const cacheKeys = coreTable(db, identityRoutingCacheKeys);
	if (coreStore(db) === "postgres") {
		const pruned = await db
			.delete(cacheKeys)
			// A row renewed after the subquery read it has a new ctid and is kept.
			.where(sql`ctid = ANY(ARRAY(
			SELECT ctid FROM ${cacheKeys}
			WHERE ${cacheKeys.expiresAt} < ${cutoff}
			ORDER BY ${cacheKeys.expiresAt}
			LIMIT 1000
		))`)
			.returning({ key: cacheKeys.key });
		return pruned.length;
	}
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
	const cacheKeys = coreTable(db, identityRoutingCacheKeys);
	return db
		.select({ key: cacheKeys.key })
		.from(cacheKeys)
		.where(eq(cacheKeys.organizationId, organizationId));
}
