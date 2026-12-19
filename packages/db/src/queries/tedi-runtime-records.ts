import { and, desc, eq, lt, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import {
	type NewTediRuntimeSnapshot,
	type TediRuntimeSnapshot,
	tediRuntimeSnapshots,
} from "../schema/tedi-runtime";
import {
	type NewTediUsageEvent,
	type TediUsageEvent,
	tediUsageEvents,
} from "../schema/tedi-usage";
import { tedis } from "../schema/tedis";
import { chunkForBoundParams } from "../utils/batch";
import { getAffectedRows } from "../utils/d1-result";

/**
 * Append runtime snapshot (observed state projection from runtime plane).
 */
export async function createRuntimeSnapshot(
	db: DbClient,
	data: Omit<NewTediRuntimeSnapshot, "channelStatus" | "deviceStatus"> & {
		channelStatus?: unknown;
		deviceStatus?: unknown;
	},
): Promise<TediRuntimeSnapshot> {
	const results = await db
		.insert(tediRuntimeSnapshots)
		.values(data as NewTediRuntimeSnapshot)
		.returning();
	return results[0]!;
}

/**
 * Get latest runtime snapshot for a tedi.
 */
export async function getLatestRuntimeSnapshot(
	db: DbClient,
	tediId: string,
): Promise<TediRuntimeSnapshot | undefined> {
	const results = await db
		.select()
		.from(tediRuntimeSnapshots)
		.where(eq(tediRuntimeSnapshots.tediId, tediId))
		.orderBy(desc(tediRuntimeSnapshots.observedAt))
		.limit(1);
	return results[0];
}

/**
 * Add immutable usage events for billing/audit ledgers.
 */
export async function createUsageEvents(
	db: DbClient,
	events: Array<
		Omit<NewTediUsageEvent, "metadata"> & {
			metadata?: unknown;
		}
	>,
): Promise<TediUsageEvent[]> {
	if (events.length === 0) return [];
	// D1 caps bound parameters at 100/query (not SQLite's 999 default).
	// tediUsageEvents binds up to 8 columns/row; this insert had no chunking
	// at all (unbounded caller-supplied array). 10 rows (80 params) is the
	// safe margin. See packages/db/src/queries/tedi-usage.ts for the same
	// bug class (tedi_call_costs).
	const USAGE_EVENTS_CHUNK_SIZE = 10;
	const inserted: TediUsageEvent[] = [];
	for (const chunk of chunkForBoundParams(events, USAGE_EVENTS_CHUNK_SIZE)) {
		inserted.push(
			...(await db
				.insert(tediUsageEvents)
				.values(chunk as NewTediUsageEvent[])
				.returning()),
		);
	}
	return inserted;
}

/**
 * List recent usage events for a tedi.
 */
export async function listUsageEvents(
	db: DbClient,
	tediId: string,
	limit = 50,
): Promise<TediUsageEvent[]> {
	return db
		.select()
		.from(tediUsageEvents)
		.where(eq(tediUsageEvents.tediId, tediId))
		.orderBy(desc(tediUsageEvents.startedAt))
		.limit(limit);
}

/**
 * Delete old runtime snapshots in bounded batches, leaving any remaining
 * backlog for later calls.
 */
export async function cleanupOldSnapshots(
	db: DbQueryClient,
	olderThanDays: number = 7,
): Promise<number> {
	const snapshots = coreTable(db, tediRuntimeSnapshots);
	const tediTable = coreTable(db, tedis);
	const batchSize = 2_000;
	const maxBatches = 10;
	const cutoff = new Date(
		Date.now() - olderThanDays * 24 * 60 * 60 * 1000,
	).toISOString();
	// Every snapshot belongs to a tedi. Including its key lets SQLite use
	// the (tedi_id, observed_at) index for the age filter.
	const tediIds = db.select({ id: tediTable.id }).from(tediTable);
	const eligibleIds = db
		.select({ id: snapshots.id })
		.from(snapshots)
		.where(
			and(
				sql`${snapshots.tediId} IN ${tediIds}`,
				lt(snapshots.observedAt, cutoff),
			),
		)
		.limit(batchSize);
	const statement = db
		.delete(snapshots)
		.where(sql`${snapshots.id} IN ${eligibleIds}`);

	let deleted = 0;
	for (let batch = 0; batch < maxBatches; batch += 1) {
		const result = await db.run(statement);
		const batchDeleted = getAffectedRows(result);
		deleted += batchDeleted;
		if (batchDeleted < batchSize) break;
	}
	return deleted;
}
