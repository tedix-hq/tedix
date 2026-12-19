import { and, eq, lt, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { identityRoutingCacheKeys as cacheKeys } from "../../schema/deletion-inventory";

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
