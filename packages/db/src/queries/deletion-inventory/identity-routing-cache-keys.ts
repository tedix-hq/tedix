import { and, eq, inArray, lt, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { identityRoutingCacheKeys } from "../../schema-pg/tables/access";

export async function registerIdentityRoutingCacheKeys(
	db: DbQueryClient,
	organizationIds: readonly string[],
	key: string,
	expiresAt: string,
) {
	const batchSize = 32;
	for (let offset = 0; offset < organizationIds.length; offset += batchSize) {
		await db
			.insert(identityRoutingCacheKeys)
			.values(
				organizationIds
					.slice(offset, offset + batchSize)
					.map((organizationId) => ({ organizationId, key, expiresAt })),
			)
			.onConflictDoUpdate({
				target: [
					identityRoutingCacheKeys.organizationId,
					identityRoutingCacheKeys.key,
				],
				set: { expiresAt },
				setWhere: lt(identityRoutingCacheKeys.expiresAt, expiresAt),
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
			let confirmedExpiry = leaseExpiry;
			const batchSize = 32;
			for (
				let offset = 0;
				offset < organizationIds.length;
				offset += batchSize
			) {
				const owners = organizationIds.slice(offset, offset + batchSize);
				const columns = {
					owner: identityRoutingCacheKeys.organizationId,
					expiry: identityRoutingCacheKeys.expiresAt,
				};
				const rows = await db
					.select(columns)
					.from(identityRoutingCacheKeys)
					.where(
						and(
							eq(identityRoutingCacheKeys.key, key),
							inArray(identityRoutingCacheKeys.organizationId, owners),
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

/** The cache key directory sits on the same Postgres store as the deletion ledger. */
export async function pruneExpiredIdentityRoutingCacheKeys(
	db: DbQueryClient,
	scheduledTime: number,
) {
	// Allow for older writers whose KV TTL started after registration.
	const cutoff = new Date(scheduledTime - 60_000).toISOString();
	const pruned = await db
		.delete(identityRoutingCacheKeys)
		// A row renewed after the subquery read it has a new ctid and is kept.
		.where(sql`ctid = ANY(ARRAY(
		SELECT ctid FROM ${identityRoutingCacheKeys}
		WHERE ${identityRoutingCacheKeys.expiresAt} < ${cutoff}
		ORDER BY ${identityRoutingCacheKeys.expiresAt}
		LIMIT 1000
	))`)
		.returning({ key: identityRoutingCacheKeys.key });
	return pruned.length;
}

export async function listIdentityRoutingCacheKeys(
	db: DbQueryClient,
	organizationId: string,
) {
	return db
		.select({ key: identityRoutingCacheKeys.key })
		.from(identityRoutingCacheKeys)
		.where(eq(identityRoutingCacheKeys.organizationId, organizationId));
}
