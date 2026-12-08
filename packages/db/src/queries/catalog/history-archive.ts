/**
 * Catalog sync-log and health-history archive: verified copies in LOGS_DB.
 *
 * Core keeps the catalog definitions, status authority and every source row.
 * The pilot copies finished rows and never deletes from core, so a row can sit
 * in both stores. Readers list core first and dedupe by id.
 */

import { and, asc, eq, gt, inArray, isNotNull, lt, or } from "drizzle-orm";
import { getLogStores } from "../../client";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	appCatalogHealthHistory as schemaHealthHistory,
	appCatalogSyncLogs as schemaSyncLogs,
} from "../../schema/catalog";
import {
	archivedCatalogHealthHistory,
	archivedCatalogSyncLogs,
} from "../../schema/logs-db";
import { chunkForBoundParams } from "../../utils/batch";

/** Rows one copy call reads, verifies and reports. */
export const CATALOG_HISTORY_COPY_PAGE_ROWS = 100;

/** Historical partitions: every bound logs database except the active writer. */
export function historicalCatalogPartitions(db: object): DbQueryClient[] {
	const stores = getLogStores(db);
	return (stores?.partitions ?? [])
		.filter(({ db: partition }) => partition !== stores?.logs)
		.map(({ db: partition }) => partition);
}

/** Every bound logs partition, writer first. */
export function catalogHistoryPartitions(db: object): DbQueryClient[] {
	return (getLogStores(db)?.partitions ?? []).map(({ db: p }) => p);
}

/** Key-order-independent form, because Postgres JSON may reorder object keys. */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, v) =>
		v && typeof v === "object" && !Array.isArray(v)
			? Object.fromEntries(
					Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
				)
			: v,
	);
}

export class CatalogHistoryCopyError extends Error {}

export interface CatalogSyncLogCopyScope {
	/** Exclusive UTC upper bound on `completedAt`; the same value on every retry. */
	before: string;
	after?: { startedAt: string; id: string };
}

export interface CatalogHistoryCopyResult<C> {
	verifiedRows: number;
	/** Pass back as `after`; null when this page was the last. */
	next: C | null;
}

/**
 * Copy one verified page of finished sync logs (status completed or failed with
 * a completion time before the cutoff). Running rows never move. Ids already in
 * a historical partition count as archived and are verified there instead.
 */
export async function copyCompletedCatalogSyncLogs(
	core: DbQueryClient,
	logs: DbQueryClient,
	scope: CatalogSyncLogCopyScope,
	historical: readonly DbQueryClient[] = historicalCatalogPartitions(core),
): Promise<CatalogHistoryCopyResult<{ startedAt: string; id: string }>> {
	const source = coreTable(core, schemaSyncLogs);
	const cursor = scope.after;
	const rows = await core
		.select()
		.from(source)
		.where(
			and(
				inArray(source.status, ["completed", "failed"]),
				isNotNull(source.completedAt),
				lt(source.completedAt, scope.before),
				cursor
					? or(
							gt(source.startedAt, cursor.startedAt),
							and(
								eq(source.startedAt, cursor.startedAt),
								gt(source.id, cursor.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(asc(source.startedAt), asc(source.id))
		.limit(CATALOG_HISTORY_COPY_PAGE_ROWS + 1);
	const page = rows.slice(0, CATALOG_HISTORY_COPY_PAGE_ROWS);
	const archive = archivedCatalogSyncLogs;
	for (const batch of chunkForBoundParams(page, 8)) {
		const ids = batch.map(({ id }) => id);
		const elsewhere = new Set<string>();
		for (const partition of historical) {
			const found = await partition
				.select({ id: archive.id })
				.from(archive)
				// bound-params: ids come from one batch of at most 8 rows.
				.where(inArray(archive.id, ids));
			for (const { id } of found) elsewhere.add(id);
		}
		const toWrite = batch.filter(({ id }) => !elsewhere.has(id));
		if (toWrite.length)
			await logs.insert(archive).values(toWrite).onConflictDoNothing();
		const archived = new Set<string>();
		for (const store of [logs, ...historical]) {
			const copied = await store
				.select()
				.from(archive)
				// bound-params: ids come from one batch of at most 8 rows.
				.where(inArray(archive.id, ids))
				.orderBy(asc(archive.startedAt), asc(archive.id));
			const expected = batch.filter(({ id }) =>
				copied.some((row) => row.id === id),
			);
			if (canonical(copied) !== canonical(expected))
				throw new CatalogHistoryCopyError(
					"Archived catalog sync logs differ from the core page",
				);
			for (const { id } of copied) archived.add(id);
		}
		if (archived.size !== ids.length)
			throw new CatalogHistoryCopyError(
				"A catalog sync log is missing after the copy",
			);
	}
	const last = page.at(-1);
	return {
		verifiedRows: page.length,
		next:
			rows.length > page.length && last
				? { startedAt: last.startedAt, id: last.id }
				: null,
	};
}

export interface CatalogHealthHistoryCopyScope {
	/** Exclusive upper bound on `checkedAt`; the same value on every retry. */
	before: string;
	after?: { checkedAt: string; id: string };
}

/** Copy one verified page of health checks older than the cutoff. */
export async function copyCatalogHealthHistory(
	core: DbQueryClient,
	logs: DbQueryClient,
	scope: CatalogHealthHistoryCopyScope,
	historical: readonly DbQueryClient[] = historicalCatalogPartitions(core),
): Promise<CatalogHistoryCopyResult<{ checkedAt: string; id: string }>> {
	const source = coreTable(core, schemaHealthHistory);
	const cursor = scope.after;
	const rows = await core
		.select()
		.from(source)
		.where(
			and(
				lt(source.checkedAt, scope.before),
				cursor
					? or(
							gt(source.checkedAt, cursor.checkedAt),
							and(
								eq(source.checkedAt, cursor.checkedAt),
								gt(source.id, cursor.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(asc(source.checkedAt), asc(source.id))
		.limit(CATALOG_HISTORY_COPY_PAGE_ROWS + 1);
	const page = rows.slice(0, CATALOG_HISTORY_COPY_PAGE_ROWS);
	const archive = archivedCatalogHealthHistory;
	for (const batch of chunkForBoundParams(page, 6)) {
		const ids = batch.map(({ id }) => id);
		const elsewhere = new Set<string>();
		for (const partition of historical) {
			const found = await partition
				.select({ id: archive.id })
				.from(archive)
				// bound-params: ids come from one batch of at most 8 rows.
				.where(inArray(archive.id, ids));
			for (const { id } of found) elsewhere.add(id);
		}
		const toWrite = batch.filter(({ id }) => !elsewhere.has(id));
		if (toWrite.length)
			await logs.insert(archive).values(toWrite).onConflictDoNothing();
		const archived = new Set<string>();
		for (const store of [logs, ...historical]) {
			const copied = await store
				.select()
				.from(archive)
				// bound-params: ids come from one batch of at most 8 rows.
				.where(inArray(archive.id, ids))
				.orderBy(asc(archive.checkedAt), asc(archive.id));
			const expected = batch.filter(({ id }) =>
				copied.some((row) => row.id === id),
			);
			if (canonical(copied) !== canonical(expected))
				throw new CatalogHistoryCopyError(
					"Archived catalog health history differs from the core page",
				);
			for (const { id } of copied) archived.add(id);
		}
		if (archived.size !== ids.length)
			throw new CatalogHistoryCopyError(
				"A catalog health check is missing after the copy",
			);
	}
	const last = page.at(-1);
	return {
		verifiedRows: page.length,
		next:
			rows.length > page.length && last
				? { checkedAt: last.checkedAt, id: last.id }
				: null,
	};
}
