import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	runtimeProfiles,
	tediRuntimeLeases as leases,
	tedis,
} from "../schema-pg/core";

/**
 * List tedis whose assigned runtime profile sets `runtimePolicy.alwaysOn=true`.
 *
 * Used by the keepalive cron in apps/api to wake any always-on tedi that
 * Cloudflare Sandbox has reaped (max_instances cap, placement migration,
 * region resync — anything that bypasses keepAlive). Returns id + slug only;
 * the cron probes health and calls TEDI_SERVICE.fetch to wake.
 *
 * Tedis without an assigned profile (FK NULL) are
 * excluded, and so are retired tedis — retirement keeps the row (and its
 * memory) alive, so without this predicate the keepalive cron would keep
 * resurrecting workers their organization has already retired.
 */
export async function getAlwaysOnTedis(
	db: DbClient,
): Promise<Array<{ id: string; slug: string }>> {
	const rows = await db
		.select({ id: tedis.id, slug: tedis.slug })
		.from(tedis)
		.innerJoin(
			runtimeProfiles,
			and(
				eq(tedis.runtimeProfileId, runtimeProfiles.id),
				or(
					eq(runtimeProfiles.organizationId, tedis.organizationId),
					eq(runtimeProfiles.scope, "system"),
				),
			),
		)
		.where(
			and(
				sql`${runtimeProfiles.config} #> '{runtimePolicy,alwaysOn}' = 'true'::jsonb`,
				isNull(tedis.retiredAt),
			),
		);
	return rows;
}

export interface TryAcquireTediRuntimeLeaseParams {
	tediId: string;
	name: string;
	owner: string;
	ttlMs: number;
	nowMs?: number;
}

/**
 * Try to acquire a short-lived per-tedi runtime lease.
 *
 * The insert and conditional takeover each grant the lease to at most one
 * caller. Expired rows are updated in place.
 */
export async function tryAcquireTediRuntimeLease(
	db: DbClient,
	params: TryAcquireTediRuntimeLeaseParams,
): Promise<boolean> {
	const nowMs = params.nowMs ?? Date.now();
	const expiresAt = nowMs + params.ttlMs;
	const leaseId = `${params.tediId}:${params.name}`;
	const values = {
		id: leaseId,
		tediId: params.tediId,
		name: params.name,
		owner: params.owner,
		expiresAt,
	};

	// Either the primary key or the unique (tedi_id, name) can report contention.
	const inserted = await db
		.insert(leases)
		.values(values)
		.onConflictDoNothing()
		.returning({ id: leases.id });
	if (inserted.length !== 0) return true;

	const updated = await db
		.update(leases)
		.set({
			owner: params.owner,
			expiresAt,
			updatedAt: sql`(CURRENT_TIMESTAMP)`,
		})
		.where(and(eq(leases.id, leaseId), lte(leases.expiresAt, nowMs)))
		.returning({ id: leases.id });
	return updated.length !== 0;
}

export interface ReleaseTediRuntimeLeaseParams {
	tediId: string;
	name: string;
	owner?: string;
}

/**
 * Release a per-tedi runtime lease held by the caller.
 *
 * Startup coordination needs a real critical section rather than a pure debounce:
 * a successful gateway start must not block a later recovery until the original
 * TTL expires. When `owner` is provided, only that caller's lease is removed.
 */
export async function releaseTediRuntimeLease(
	db: DbClient,
	params: ReleaseTediRuntimeLeaseParams,
): Promise<void> {
	const leaseId = `${params.tediId}:${params.name}`;
	await db
		.delete(leases)
		.where(
			params.owner
				? and(eq(leases.id, leaseId), eq(leases.owner, params.owner))
				: eq(leases.id, leaseId),
		);
}
