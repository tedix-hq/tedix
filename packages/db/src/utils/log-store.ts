/**
 * Merge helpers for readers that span the main database and the logs
 * database (`log-stores.ts` `getLogStores`).
 *
 * Rules every merged reader follows:
 * - Run the SAME statement against each store, with the same filters and the
 *   same cursor, so each store applies tenant scope and the cursor itself.
 * - Never apply OFFSET per store: each store returns `limit + offset` rows and
 *   the offset is applied to the merged, ordered set.
 * - Dedupe by `id`. During a move a row can exist in both stores for a moment
 *   (copied to the logs store, not yet removed from the main one); the main
 *   store's copy wins because it is listed first.
 */

import { getLogStores, type LogStores } from "../log-stores";
import type { DbQueryClient } from "../query-client";
import {
	getCachedLogPartition,
	readLogPartition,
} from "../queries/log-partitions";
import type {
	LogArchiveFilters,
	LogArchiveReadRequest,
	LogArchiveSource,
} from "./log-archive";

export interface ReadLogStoresOptions {
	from?: string;
	to?: string;
	/**
	 * Search unknown ranges without waiting for their directory. `true` also
	 * learns historical ranges in parallel; `"no-refresh"` does no directory I/O.
	 */
	cachedRangesOnly?: boolean | "no-refresh";
	/**
	 * For index-guarded reads, search the `LOGS_DB` writer unless its range is
	 * cached. Its open active range rarely prunes, so its directory read only adds latency.
	 */
	searchWriter?: boolean;
	signal?: AbortSignal;
	/** Defaults to main-first so moved-row deduplication keeps the main copy. */
	order?: "main-first" | "logs-first";
}

/**
 * Run `read` against main and overlapping partitions; null when the client has no
 * logs store, so the caller falls through to its single-store statement.
 */
export async function readLogStores<T>(
	db: object,
	read: (store: DbQueryClient) => Promise<T>,
	options: ReadLogStoresOptions = {},
): Promise<T[] | null> {
	options.signal?.throwIfAborted();
	const stores = getLogStores(db);
	if (!stores) return null;
	const logs = await overlappingLogPartitions(stores.partitions, options);
	// Partition discovery can finish after the caller has closed its main store.
	options.signal?.throwIfAborted();
	return Promise.all(
		(options.order === "logs-first"
			? [...logs, stores.main]
			: [stores.main, ...logs]
		).map(read),
	);
}

export async function overlappingLogPartitions(
	bindings: LogStores["partitions"],
	options: Pick<
		ReadLogStoresOptions,
		"from" | "to" | "cachedRangesOnly" | "searchWriter"
	>,
) {
	const partitions = await Promise.all(
		bindings.map(async ({ binding, db }) => {
			// Without time bounds every partition overlaps; no directory read can prune it.
			if (!options.from && !options.to) return db;
			const row =
				options.cachedRangesOnly ||
				(options.searchWriter && binding === "LOGS_DB")
					? getCachedLogPartition(db)
					: await readLogPartition(db);
			if (row === undefined) {
				// Learn the range beside this search, so later point lookups stop
				// waking a sealed partition that cannot hold their rows.
				if (options.cachedRangesOnly === true && binding !== "LOGS_DB")
					void readLogPartition(db).catch(() => {});
				return db;
			}
			if (!row) throw new Error("Logs partition has no log_partition row");
			// Inclusive bounds are conservative for strict cursors and second-granular audit rows.
			const overlaps =
				(!options.to || Date.parse(row.fromTs) <= Date.parse(options.to)) &&
				(!options.from ||
					!row.toTs ||
					Date.parse(row.toTs) >= Date.parse(options.from));
			return overlaps ? db : null;
		}),
	);
	return partitions.filter((db) => db !== null);
}

export interface ReadLogStoresAndArchivesOptions<
	T,
> extends ReadLogStoresOptions {
	/** Extra sources beyond `getLogStores(db).archives`; deduped by identity. */
	archives?: readonly LogArchiveSource[];
	/**
	 * Read one archive source with the same filters/cursor the database `read`
	 * callback received. Archive pages are appended after every database page so
	 * main-first dedupe still wins while a partition overlaps its archive.
	 */
	readArchive: (source: LogArchiveSource) => Promise<T[]>;
}

/**
 * `readLogStores` plus registered archive sources. Returns null only when the
 * client has neither logs bindings nor archives, preserving the single-store
 * fallback.
 */
export async function readLogStoresAndArchives<T>(
	db: object,
	read: (store: DbQueryClient) => Promise<T[]>,
	options: ReadLogStoresAndArchivesOptions<T>,
): Promise<T[][] | null> {
	const stores = getLogStores(db);
	const archives = [
		...new Set([...(stores?.archives ?? []), ...(options.archives ?? [])]),
	];
	if (!stores && archives.length === 0) return null;
	const pages = stores ? await readLogStores(db, read, options) : [];
	options.signal?.throwIfAborted();
	const archivePages = await Promise.all(
		archives.map((source) => options.readArchive(source)),
	);
	return [...(pages ?? []), ...archivePages];
}

/** Fill one source's contribution before the merged reader applies its offset. */
export async function readFilteredArchiveRows<T extends { id: string }>(
	source: LogArchiveSource,
	request: LogArchiveReadRequest,
	matches: (row: T) => boolean,
	signal?: AbortSignal,
): Promise<T[]> {
	const rows: T[] = [];
	const seen = new Set<string>();
	let cursor = request.cursor;
	// Try a small read first, then batch sparse matches to avoid one archive
	// read per row for queries with a small limit.
	let pageSize = Math.min(request.limit, 1000);
	while (rows.length < request.limit) {
		signal?.throwIfAborted();
		const page = await source.readPage<T>({
			...request,
			cursor,
			limit: pageSize,
		});
		signal?.throwIfAborted();
		for (const row of page.rows) {
			if (!matches(row) || seen.has(row.id)) continue;
			seen.add(row.id);
			rows.push(row);
			if (rows.length >= request.limit) return rows;
		}
		if (!page.hasMore) break;
		if (!page.nextCursor || page.nextCursor === cursor)
			throw new Error("Archive page did not advance its cursor");
		cursor = page.nextCursor;
		pageSize = 1000;
	}
	return rows;
}

/**
 * Archived rows that pass `filters` on physical columns and `matches` on the
 * row, in the order the logs databases return them: their indexes run oldest
 * first when a read names no order, and compare IDs bytewise.
 */
export function readArchivedLogRows<T extends { id: string }>(
	source: LogArchiveSource,
	request: Omit<LogArchiveReadRequest, "limit" | "order" | "binaryIdOrder"> & {
		order?: "asc" | "desc";
		limit?: number;
	},
	matches: (row: T) => boolean = () => true,
	signal?: AbortSignal,
): Promise<T[]> {
	return readFilteredArchiveRows<T>(
		source,
		{
			...request,
			order: request.order ?? "asc",
			limit: request.limit ?? Infinity,
			binaryIdOrder: true,
		},
		matches,
		signal,
	);
}

/** Milliseconds of a stored text time; SQLite writes UTC without a zone. */
export function storedTimeMs(value: string): number {
	return Date.parse(
		/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?$/.test(value)
			? `${value.replace(" ", "T")}Z`
			: value,
	);
}

/** Archive filters for one exact value or a list; empty when neither is given. */
export function archiveColumnFilter(
	column: string,
	value: string | readonly string[] | undefined,
): LogArchiveFilters {
	if (value === undefined) return {};
	return { [column]: { in: typeof value === "string" ? [value] : value } };
}

export interface MergeLogStoreRowsOptions<T> {
	/** Total order of the merged set; omit to keep per-store order, main first. */
	compare?: (a: T, b: T) => number;
	limit?: number;
	offset?: number;
}

/** Dedupe by id, order, then apply offset and limit to the merged set. */
export function mergeLogStoreRows<T extends { id: string }>(
	pages: readonly (readonly T[])[],
	options: MergeLogStoreRowsOptions<T> = {},
): T[] {
	const seen = new Set<string>();
	const rows: T[] = [];
	for (const page of pages) {
		for (const row of page) {
			if (seen.has(row.id)) continue;
			seen.add(row.id);
			rows.push(row);
		}
	}
	if (options.compare) rows.sort(options.compare);
	const start = options.offset ?? 0;
	return options.limit === undefined
		? rows.slice(start)
		: rows.slice(start, start + options.limit);
}

/** UTF-8 binary text order, as used by SQLite and Postgres COLLATE "C". */
export function compareLogText(a: string, b: string): number {
	for (let index = 0; index < Math.min(a.length, b.length); index++) {
		if (a[index] === b[index]) continue;
		return a.codePointAt(index)! - b.codePointAt(index)!;
	}
	return a.length - b.length;
}

/** `(createdAt, id)` text ordering shared by the runtime event tables. */
export function compareCreatedAtId<T extends { createdAt: string; id: string }>(
	direction: "asc" | "desc",
	compareText = (a: string, b: string) => a.localeCompare(b),
): (a: T, b: T) => number {
	const sign = direction === "desc" ? -1 : 1;
	return (a, b) =>
		sign * (compareText(a.createdAt, b.createdAt) || compareText(a.id, b.id));
}

/** `(timestamp, id)` ordering of audit rows, newest first when `desc`. */
export function compareTimestampId<T extends { timestamp: Date; id: string }>(
	direction: "asc" | "desc",
): (a: T, b: T) => number {
	const sign = direction === "desc" ? -1 : 1;
	return (a, b) =>
		sign *
		(a.timestamp.getTime() - b.timestamp.getTime() || a.id.localeCompare(b.id));
}
