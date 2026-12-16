import { desc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	type NewTediRuntimeSnapshot,
	type NewTediUsageEvent,
	type TediRuntimeSnapshot,
	type TediUsageEvent,
	tediRuntimeSnapshots,
	tediUsageEvents,
} from "../schema/tedis";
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
 * Delete runtime snapshots older than the given number of days.
 * Prevents unbounded table growth from 5-minute cron ticks.
 */
export async function cleanupOldSnapshots(
	db: DbClient,
	olderThanDays: number = 7,
): Promise<number> {
	const cutoff = new Date(
		Date.now() - olderThanDays * 24 * 60 * 60 * 1000,
	).toISOString();
	// Drizzle D1 delete returns D1Result which has `meta.changes` for row count
	const result = await db
		.delete(tediRuntimeSnapshots)
		.where(sql`${tediRuntimeSnapshots.observedAt} < ${cutoff}`);
	return getAffectedRows(result);
}
