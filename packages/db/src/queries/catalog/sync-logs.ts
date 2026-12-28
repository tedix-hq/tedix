import { and, desc, eq, lt } from "drizzle-orm";
import type { DbClient as Database } from "../../client";
import type {
	AppCatalogSyncLog,
	NewAppCatalogSyncLog,
} from "../../schema/catalog-sync";
import { appCatalogSyncLogs } from "../../schema-pg/tables/app-catalog";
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
 * Update a sync log entry
 */
export async function updateAppCatalogSyncLog(
	db: Database,
	id: string,
	update: Partial<Omit<NewAppCatalogSyncLog, "id" | "syncType" | "startedAt">>,
): Promise<AppCatalogSyncLog | null> {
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

/**
 * Get recent sync logs
 */
export async function getRecentAppCatalogSyncLogs(
	db: Database,
	limit = 10,
): Promise<AppCatalogSyncLog[]> {
	const partitions = catalogHistoryPartitions(db);
	const [main, ...archived] = await Promise.all([
		db
			.select()
			.from(appCatalogSyncLogs)
			.orderBy(desc(appCatalogSyncLogs.startedAt), desc(appCatalogSyncLogs.id))
			.limit(limit),
		...partitions.map((store): Promise<AppCatalogSyncLog[]> =>
			store
				.select()
				.from(archivedCatalogSyncLogs)
				.orderBy(
					desc(archivedCatalogSyncLogs.startedAt),
					desc(archivedCatalogSyncLogs.id),
				)
				.limit(limit),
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
