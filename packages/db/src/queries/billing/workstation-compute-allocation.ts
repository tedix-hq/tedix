/** Workstation container cost totals and allocation onto lease rows. */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { billingProviderUsage as schemaBillingProviderUsage } from "../../schema/billing-usage";
import { batchNonEmpty } from "../../utils/batch";

/**
 * Total attributed workstation container cost in a charge period.
 *
 * The counterpart to Cloudflare's account-level Containers figure: they say
 * what the account was billed, this says how much of it we could attribute to a
 * tenant. The gap is the unattributed remainder.
 */
export async function sumWorkstationComputeMicros(
	db: DbClient,
	periodStart: string,
	periodEnd: string,
): Promise<{ micros: number; rows: number }> {
	const usage = coreTable(db, schemaBillingProviderUsage);
	const [total] = await db
		.select({
			micros: sql<number>`COALESCE(SUM(${usage.providerCostMicros}), 0)`,
			rows: sql<number>`COUNT(*)`,
		})
		.from(usage)
		.where(
			and(
				eq(usage.usageKind, "workstation_compute"),
				gte(usage.occurredAt, periodStart),
				lt(usage.occurredAt, periodEnd),
			),
		);
	return { micros: Number(total?.micros ?? 0), rows: Number(total?.rows ?? 0) };
}

export interface WorkstationComputeAllocationTarget {
	id: string;
	organizationId: string | null;
	quantity: number;
	metadata: Record<string, JsonValue>;
}

/**
 * Workstation container rows eligible to receive a share of a Containers bill.
 *
 * Ordered by id so the allocator's largest-remainder tie-break is stable across
 * reruns: the same period must always distribute the same rounding cents to the
 * same rows, or replaying a settled window would silently move cost between
 * tenants.
 */
export async function listWorkstationComputeForAllocation(
	db: DbClient,
	options: { periodStart: string; periodEnd: string; limit: number },
): Promise<WorkstationComputeAllocationTarget[]> {
	const usage = coreTable(db, schemaBillingProviderUsage);
	const rows = await db
		.select({
			id: usage.id,
			metadata: usage.metadata,
			organizationId: usage.organizationId,
			quantity: usage.quantity,
		})
		.from(usage)
		.where(
			and(
				eq(usage.usageKind, "workstation_compute"),
				gte(usage.occurredAt, options.periodStart),
				lt(usage.occurredAt, options.periodEnd),
			),
		)
		.orderBy(usage.id)
		.limit(options.limit);
	return rows.map((row) => ({
		id: row.id,
		metadata: row.metadata ?? {},
		organizationId: row.organizationId,
		quantity: Number(row.quantity ?? 0),
	}));
}

/**
 * Write allocated container cost onto existing `workstation_compute` rows.
 *
 * An UPDATE rather than a new row on purpose: the lease row already carries the
 * org, tedi, Work Item, and quantity, and it is unique on
 * `provider_usage_id`. Inserting a parallel priced row would double the
 * attributed quantity and break the very reconciliation this feeds.
 *
 * `db.batch()` is the transaction primitive here — D1 rejects `BEGIN`, so
 * `db.transaction()` would fail at runtime while passing every local test.
 */
export async function applyWorkstationComputeCostAllocation(
	db: DbClient,
	allocations: {
		id: string;
		providerCostMicros: number;
		metadata: Record<string, JsonValue>;
	}[],
): Promise<number> {
	if (allocations.length === 0) return 0;
	// Each statement binds 4 parameters, far under D1's 100-per-statement cap;
	// the chunk exists to keep one batch payload bounded on a backlog replay.
	const CHUNK = 25;
	const usage = coreTable(db, schemaBillingProviderUsage);
	let updated = 0;
	for (let index = 0; index < allocations.length; index += CHUNK) {
		const chunk = allocations.slice(index, index + CHUNK);
		await db.batch(
			batchNonEmpty(
				chunk.map((allocation) =>
					db
						.update(usage)
						.set({
							metadata: allocation.metadata,
							providerCostMicros: allocation.providerCostMicros,
							providerCostQuality: "provider_reconciled",
						})
						.where(eq(usage.id, allocation.id)),
				),
			),
		);
		updated += chunk.length;
	}
	return updated;
}
