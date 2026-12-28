import { and, eq, lte, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { tediRuntimeLeases as leases } from "../schema-pg/tables/tedis";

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
