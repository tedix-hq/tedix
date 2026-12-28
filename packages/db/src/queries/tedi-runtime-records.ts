import { and, desc, eq, lt, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import type {
	NewTediRuntimeSnapshot,
	TediRuntimeSnapshot,
} from "../schema/tedi-runtime";
import {
	type NewTediUsageEvent,
	type TediUsageEvent,
} from "../schema/tedi-usage";
import {
	tediUsageEvents,
	tediRuntimeSnapshots,
	tedis,
} from "../schema-pg/tables/tedis";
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
	const USAGE_EVENTS_CHUNK_SIZE = 500;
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
	const batchSize = 2_000;
	const maxBatches = 10;
	const cutoff = new Date(
		Date.now() - olderThanDays * 24 * 60 * 60 * 1000,
	).toISOString();
	// Every snapshot belongs to a tedi. Including its key lets Postgres use
	// the (tedi_id, observed_at) index for the age filter.
	const tediIds = db.select({ id: tedis.id }).from(tedis);
	const eligibleIds = db
		.select({ id: tediRuntimeSnapshots.id })
		.from(tediRuntimeSnapshots)
		.where(
			and(
				sql`${tediRuntimeSnapshots.tediId} IN ${tediIds}`,
				lt(tediRuntimeSnapshots.observedAt, cutoff),
			),
		)
		.limit(batchSize);
	const statement = db
		.delete(tediRuntimeSnapshots)
		.where(sql`${tediRuntimeSnapshots.id} IN ${eligibleIds}`);

	let deleted = 0;
	for (let batch = 0; batch < maxBatches; batch += 1) {
		const result = await db.run(statement);
		const batchDeleted = getAffectedRows(result);
		deleted += batchDeleted;
		if (batchDeleted < batchSize) break;
	}
	return deleted;
}
