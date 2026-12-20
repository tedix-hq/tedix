import { and, desc, eq, lt } from "drizzle-orm";
import type { DbClient as Database } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	type AppCatalogSyncLog,
	appCatalogSyncLogs as schemaAppCatalogSyncLogs,
	type NewAppCatalogSyncLog,
} from "../../schema/catalog-sync";
import { archivedCatalogSyncLogs } from "../../schema/logs-db";
import { getAffectedRows } from "../../utils/d1-result";
import { mergeLogStoreRows } from "../../utils/log-store";
import { catalogHistoryPartitions } from "./history-archive";
import * as snapshotFeed from "./snapshot-feed";

// Preserve the existing sync-logs import path for snapshot and listing helpers.
export const catalogFeedKey = snapshotFeed.catalogFeedKey;
export const disableOrphanedCatalogApps =
	snapshotFeed.disableOrphanedCatalogApps;
export const ensureCatalogSnapshotSyncLog =
	snapshotFeed.ensureCatalogSnapshotSyncLog;
export const failCatalogSnapshotDispatch =
	snapshotFeed.failCatalogSnapshotDispatch;
export const markStaleFeedStoreListingsAsRemoved =
	snapshotFeed.markStaleFeedStoreListingsAsRemoved;
export const markStoreListingsAsRemoved =
	snapshotFeed.markStoreListingsAsRemoved;
export const SNAPSHOT_FEED_MARKER = snapshotFeed.SNAPSHOT_FEED_MARKER;
export const startCatalogSnapshotSyncLog =
	snapshotFeed.startCatalogSnapshotSyncLog;

/**
 * Create a new sync log entry
 */
export async function createAppCatalogSyncLog(
	db: Database,
	log: Omit<NewAppCatalogSyncLog, "id">,
): Promise<AppCatalogSyncLog> {
	const appCatalogSyncLogs = coreTable(db, schemaAppCatalogSyncLogs);
	const id = crypto.randomUUID();

	await db.insert(appCatalogSyncLogs).values({
		id,
		...log,
	});

	const result = await db
		.select()
		.from(appCatalogSyncLogs)
		.where(eq(appCatalogSyncLogs.id, id))
		.limit(1);

	const created = result[0];
	if (!created) throw new Error(`Failed to create app catalog sync log: ${id}`);
	return created;
}

/**
 * Update a sync log entry
 */
export async function updateAppCatalogSyncLog(
	db: Database,
	id: string,
	update: Partial<Omit<NewAppCatalogSyncLog, "id" | "syncType" | "startedAt">>,
): Promise<AppCatalogSyncLog | null> {
	const appCatalogSyncLogs = coreTable(db, schemaAppCatalogSyncLogs);
	await db
		.update(appCatalogSyncLogs)
		.set(update)
		.where(eq(appCatalogSyncLogs.id, id));

	const result = await db
		.select()
		.from(appCatalogSyncLogs)
		.where(eq(appCatalogSyncLogs.id, id))
		.limit(1);

	return result[0] ?? null;
}

/** Repair only a still-running log after the caller verifies native terminal failure. */
export async function failRunningAppCatalogSyncLog(
	db: Database,
	id: string,
	error: string,
	completedAt: string,
) {
	const appCatalogSyncLogs = coreTable(db, schemaAppCatalogSyncLogs);
	const result = await db
		.update(appCatalogSyncLogs)
		.set({ status: "failed", error, completedAt })
		.where(
			and(
				eq(appCatalogSyncLogs.id, id),
				eq(appCatalogSyncLogs.status, "running"),
			),
		);
	return getAffectedRows(result);
}

/**
 * Get recent sync logs
 */
export async function getRecentAppCatalogSyncLogs(
	db: Database,
	limit = 10,
): Promise<AppCatalogSyncLog[]> {
	const appCatalogSyncLogs = coreTable(db, schemaAppCatalogSyncLogs);
	const read = (
		store: Database,
		table: typeof appCatalogSyncLogs | typeof archivedCatalogSyncLogs,
	): Promise<AppCatalogSyncLog[]> =>
		store
			.select()
			.from(table)
			.orderBy(desc(table.startedAt), desc(table.id))
			.limit(limit);
	const partitions = catalogHistoryPartitions(db);
	const [main, ...archived] = await Promise.all([
		read(db, appCatalogSyncLogs),
		...partitions.map((store) =>
			read(store as unknown as Database, archivedCatalogSyncLogs),
		),
	]);
	if (!archived.length) return main;
	// Core is listed first, so its row wins while a copy still overlaps it.
	return mergeLogStoreRows([main, ...archived], {
		compare: (a, b) => {
			if (a.startedAt !== b.startedAt)
				return a.startedAt > b.startedAt ? -1 : 1;
			return a.id === b.id ? 0 : a.id > b.id ? -1 : 1;
		},
		limit,
	});
}

/**
 * Reconcile orphaned sync logs left running after their Workflow terminated.
 * The cutoff is supplied by the caller so policy and tests remain explicit.
 */
export async function failStaleAppCatalogSyncLogs(
	db: Database,
	cutoff: string,
	completedAt: string,
): Promise<number> {
	const appCatalogSyncLogs = coreTable(db, schemaAppCatalogSyncLogs);
	const result = await db
		.update(appCatalogSyncLogs)
		.set({
			status: "failed",
			completedAt,
			error: "Workflow did not complete before the stale sync cutoff",
		})
		.where(
			and(
				eq(appCatalogSyncLogs.status, "running"),
				lt(appCatalogSyncLogs.startedAt, cutoff),
			),
		);

	return getAffectedRows(result);
}
