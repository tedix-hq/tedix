/**
 * Paced, read-only export of D1 rows that never reach the EU `d1-archive`:
 * history rows still in the logs databases (including MCP telemetry written
 * there directly before the Logpush cutover) and main `work_events`.
 *
 * Each source table is read in `rowid` order after a cursor kept in the lake
 * bucket, 500 rows per statement with a pause between pages. Every page is
 * journaled with its exact chunk bytes before publication. A retry replays
 * those bytes before reading the next page, even if the source has changed.
 */
import { gzipSync } from "node:zlib";
import {
	createHistoryReader,
	HISTORY_TABLES,
	type HistoryRead,
	type HistoryRow,
	type HistoryTable,
} from "@tedix/db/queries/history-export";
import type { HistoryBucket } from "./history-bucket";
import { rowTime, sha256 } from "./history-export";

export const EXPORT_PREFIX = "d1-export/v1";
export const LOGS_EXPORT_TABLES = [
	"audit_events",
	"tedi_call_costs",
	"tedi_usage_events",
] as const;
export const MAIN_EXPORT_TABLES = ["work_events"] as const;
/** Same pause as the retention mover's pages on live D1. */
export const EXPORT_PAGE_PAUSE_MS = 1000;
const CURSORS = "lake/v1/_export_cursors";
/** Archive owner for rows whose owner column is empty or whose tedi is gone. */
const PLATFORM_OWNER = "_platform";
const UNATTRIBUTED_OWNER = "_unattributed";
const utf8 = new TextEncoder();

/**
 * Handle up to 16 objects at once, starting the next as soon as one finishes,
 * and return results in input order. After a failure no new object starts;
 * in-flight requests drain before the first error is thrown, so replay can
 * still remove its temporary files safely.
 */
export async function mapLakeObjects<T, R>(
	items: readonly T[],
	handle: (item: T) => Promise<R>,
	concurrency = 16,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	let failure: { reason: unknown } | undefined;
	const worker = async () => {
		while (!failure && next < items.length) {
			const index = next++;
			try {
				results[index] = await handle(items[index]!);
			} catch (reason) {
				failure ??= { reason };
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(concurrency, items.length) }, worker),
	);
	if (failure) throw failure.reason;
	return results;
}

/** Elapsed milliseconds on a monotonic clock. */
export const monotonicMs = () => performance.now();

export type LakeLog = (line: string) => void;
export const stderrLog: LakeLog = (line) =>
	console.error(`[archive-lake] ${line}`);

export interface ExportStore {
	binding: string;
	read: HistoryRead;
}

export interface ExportCursor {
	binding: string;
	table: string;
	after: number;
	updatedAt: string;
	pending?: ExportPage;
}

interface ExportPage {
	after: number;
	rows: number;
	days: Record<string, number>;
	chunks: { key: string; base64: string }[];
}

type Bucket = Pick<HistoryBucket, "get" | "put"> & {
	readJson<T>(key: string): Promise<T | null>;
};

export interface ExportTableResult {
	binding: string;
	table: string;
	from: number;
	after: number;
	highWater: number;
	rows: number;
	objects: number;
	/** Rows exported per UTC day of each row's own time column. */
	days: Record<string, number>;
	stoppedBy: "done" | "page_budget" | "time_budget";
	/** D1 pages read or journaled pages published in this run. */
	pages: number;
	elapsedMs: number;
	/** Time spent in D1 page reads, and in R2 cursor and chunk writes. */
	d1Ms: number;
	writeMs: number;
}

function historyTable(name: string): HistoryTable {
	const table = HISTORY_TABLES.find((entry) => entry.table === name);
	if (!table) throw new Error(`Unknown history table ${name}`);
	return table;
}

/** Convert epoch seconds (including Postgres fractions), integer milliseconds, or ISO datetimes. */
export function auditTimestampSeconds(value: unknown): number | null {
	let ms: number;
	if (typeof value === "number") {
		// Current-era epoch seconds have 10 digits and milliseconds have 13.
		const milliseconds = Math.abs(value) >= 100_000_000_000;
		const integral = milliseconds ? value : Math.floor(value);
		if (!Number.isSafeInteger(integral)) return null;
		ms = milliseconds ? integral : integral * 1000;
	} else if (typeof value === "string") {
		const match =
			/^(\d{4}-\d{2}-\d{2})[T ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.exec(
				value,
			);
		if (!match) return null;
		const date = new Date(match[1]!);
		if (
			!Number.isFinite(date.getTime()) ||
			!date.toISOString().startsWith(match[1]!)
		)
			return null;
		ms = Date.parse(value.replace(" ", "T") + (match[2] ? "" : "Z"));
	} else {
		return null;
	}
	// Partition paths use four-digit UTC years.
	return ms >= -62_167_219_200_000 && ms < 253_402_300_800_000
		? Math.floor(ms / 1000)
		: null;
}

function exportDay(table: HistoryTable, row: HistoryRow): string {
	if (table.table !== "audit_events") return rowTime(table, row)!.slice(0, 10);
	const seconds = auditTimestampSeconds(row.timestamp);
	return seconds === null
		? "undated"
		: new Date(seconds * 1000).toISOString().slice(0, 10);
}

export function exportChunkKey(
	table: string,
	binding: string,
	owner: string,
	rows: HistoryRow[],
	digest: string,
) {
	const day = exportDay(historyTable(table), rows[0]!);
	return `${EXPORT_PREFIX}/${table}/${binding}/${encodeURIComponent(owner)}/${day}/${encodeURIComponent(String(rows[0]!.id))}-${encodeURIComponent(String(rows.at(-1)!.id))}-${digest}.ndjson.gz`;
}

async function putVerified(bucket: Bucket, key: string, bytes: Uint8Array) {
	await bucket.put(key, bytes);
	if (sha256(await bucket.get(key)) !== sha256(bytes))
		throw new Error(`Export read-back digest mismatch: ${key}`);
}

async function preparePage(
	table: HistoryTable,
	binding: string,
	rows: HistoryRow[],
	after: number,
	mainReader: ReturnType<typeof createHistoryReader>,
): Promise<ExportPage> {
	const days: Record<string, number> = {};
	const groups = new Map<string, HistoryRow[]>();
	const tediOwners =
		table.table === "tedi_usage_events"
			? await mainReader.tediOrganizations([
					...new Set(rows.map((row) => String(row.tedi_id))),
				])
			: null;
	for (const row of rows) {
		const id = row.__rowid;
		if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= after)
			throw new Error(`Export pagination did not advance: ${table.table}`);
		if (typeof row.id !== "string" || !row.id)
			throw new Error(`Export row has no id: ${table.table}`);
		after = id;
		const owner = tediOwners
			? (tediOwners.get(String(row.tedi_id)) ?? UNATTRIBUTED_OWNER)
			: typeof row[table.owner] === "string" && row[table.owner]
				? String(row[table.owner])
				: PLATFORM_OWNER;
		const group = groups.get(owner) ?? [];
		group.push(row);
		groups.set(owner, group);
		const day = exportDay(table, row);
		days[day] = (days[day] ?? 0) + 1;
	}
	const chunks = Array.from(groups, ([owner, group]) => {
		const bytes = gzipSync(
			`${group.map((row) => JSON.stringify(row)).join("\n")}\n`,
		);
		return {
			key: exportChunkKey(table.table, binding, owner, group, sha256(bytes)),
			base64: bytes.toString("base64"),
		};
	});
	return { after, rows: rows.length, days, chunks };
}

export async function exportD1ToLake(params: {
	main: ExportStore;
	logs: ExportStore[];
	bucket: Bucket;
	/** Pages per table per run; the cursor resumes the rest next night. */
	maxPages: number;
	/**
	 * Wall-clock budget for the whole export. Each database shares what is
	 * left equally among its remaining tables; the cursor resumes the rest.
	 */
	timeBudgetMs?: number;
	pauseMs?: number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => Date;
	clock?: () => number;
	log?: LakeLog;
}): Promise<ExportTableResult[]> {
	const { main, logs, bucket } = params;
	const sleep = params.sleep ?? ((ms: number) => Bun.sleep(ms));
	const now = params.now ?? (() => new Date());
	const clock = params.clock ?? monotonicMs;
	const log = params.log ?? (() => {});
	const pauseMs = params.pauseMs ?? EXPORT_PAGE_PAUSE_MS;
	if (
		main.binding !== "DB" ||
		logs.some((s) => !/^LOGS_DB(_\d+)?$/.test(s.binding))
	)
		throw new Error("Export reads DB and LOGS_DB bindings only");
	const deadline =
		params.timeBudgetMs === undefined
			? undefined
			: clock() + params.timeBudgetMs;
	const mainReader = createHistoryReader(main.read);
	// After one database fails, the others stop before their next page.
	let failure: { reason: unknown } | undefined;
	const databases = [
		...logs.map((store) => ({
			store,
			tables: LOGS_EXPORT_TABLES as readonly string[],
		})),
		{ store: main, tables: MAIN_EXPORT_TABLES as readonly string[] },
	];

	/** Read a table's cursor and high water; `run` then exports its pages. */
	const openTable = async (store: ExportStore, tableName: string) => {
		let started = clock();
		const table = historyTable(tableName);
		const reader = createHistoryReader(store.read);
		const cursorKey = `${CURSORS}/${store.binding}/${tableName}.json`;
		const cursor = await bucket.readJson<ExportCursor>(cursorKey);
		if (
			cursor &&
			(cursor.binding !== store.binding ||
				cursor.table !== tableName ||
				!Number.isSafeInteger(cursor.after))
		)
			throw new Error(`Invalid export cursor: ${cursorKey}`);
		let pending = cursor?.pending;
		if (
			pending &&
			(!Number.isSafeInteger(pending.after) || pending.after <= cursor!.after)
		)
			throw new Error(`Invalid pending export page: ${cursorKey}`);
		const highWater = Math.max(
			await reader.highWater(table),
			pending?.after ?? 0,
		);
		const saveCursor = (after: number, pending?: ExportPage) =>
			putVerified(
				bucket,
				cursorKey,
				utf8.encode(
					JSON.stringify({
						binding: store.binding,
						table: tableName,
						after,
						pending,
						updatedAt: now().toISOString(),
					} satisfies ExportCursor),
				),
			);
		const result: ExportTableResult = {
			binding: store.binding,
			table: tableName,
			from: cursor?.after ?? 0,
			after: cursor?.after ?? 0,
			highWater,
			rows: 0,
			objects: 0,
			days: {},
			stoppedBy: "done",
			pages: 0,
			elapsedMs: 0,
			d1Ms: 0,
			writeMs: 0,
		};
		const label = `export ${store.binding}/${tableName}`;
		// Rowids can have gaps, so the span is an upper bound on rows left.
		log(
			`${label} start after=${result.after} highWater=${highWater} rowidSpanLeft=${Math.max(0, highWater - result.after)}${pending ? " pendingPage=1" : ""}`,
		);
		const progress = () =>
			`pages=${result.pages} rows=${result.rows} objects=${result.objects} after=${result.after} elapsedMs=${Math.round(clock() - started)} d1Ms=${Math.round(result.d1Ms)} writeMs=${Math.round(result.writeMs)}`;
		const run = async (
			tableDeadline: number | undefined,
			pacedRead: <T>(read: () => Promise<T>) => Promise<T>,
		) => {
			started = clock();
			for (;;) {
				if (failure) throw failure.reason;
				if (result.pages >= params.maxPages) {
					result.stoppedBy = "page_budget";
					break;
				}
				if (tableDeadline !== undefined && clock() >= tableDeadline) {
					result.stoppedBy = "time_budget";
					break;
				}
				if (!pending) {
					const readStarted = clock();
					const rows = await pacedRead(() =>
						reader.sequencePage(table, {
							after: result.after,
							highWater,
						}),
					);
					result.d1Ms += clock() - readStarted;
					if (!rows.length) break;
					pending = await preparePage(
						table,
						store.binding,
						rows,
						result.after,
						mainReader,
					);
					const writeStarted = clock();
					await saveCursor(result.after, pending);
					result.writeMs += clock() - writeStarted;
				}
				const writeStarted = clock();
				await mapLakeObjects(pending.chunks, async ({ key, base64 }) => {
					const bytes = Buffer.from(base64, "base64");
					if (!key.endsWith(`-${sha256(bytes)}.ndjson.gz`))
						throw new Error(`Invalid pending export chunk: ${key}`);
					await putVerified(bucket, key, bytes);
				});
				await saveCursor(pending.after);
				result.writeMs += clock() - writeStarted;
				result.pages++;
				result.after = pending.after;
				result.rows += pending.rows;
				result.objects += pending.chunks.length;
				for (const [day, count] of Object.entries(pending.days))
					result.days[day] = (result.days[day] ?? 0) + count;
				pending = undefined;
				if (result.pages % 100 === 0) log(`${label} progress ${progress()}`);
				if (result.after >= highWater) break;
			}
			result.elapsedMs = Math.round(clock() - started);
			result.d1Ms = Math.round(result.d1Ms);
			result.writeMs = Math.round(result.writeMs);
			log(
				`${label} ${result.stoppedBy} ${progress()} rowidSpanLeft=${Math.max(0, highWater - result.after)}`,
			);
		};
		return { result, rowidSpanLeft: highWater - result.after, run };
	};

	// Databases export side by side. Each one's tables run in turn, smallest
	// rowid span first, so time a small table leaves over goes to a backlog.
	// Page reads keep at least the pause between the end of one read and the
	// start of the next, so writing a page to R2 overlaps the pause.
	const perDatabase = await Promise.all(
		databases.map(async ({ store, tables }) => {
			let lastReadEnd: number | undefined;
			const pacedRead = async <T>(read: () => Promise<T>) => {
				if (lastReadEnd !== undefined) {
					const wait = lastReadEnd + pauseMs - clock();
					if (wait > 0) await sleep(wait);
				}
				try {
					return await read();
				} finally {
					lastReadEnd = clock();
				}
			};
			const opened = [];
			try {
				for (const tableName of tables)
					opened.push(await openTable(store, tableName));
				const order = [...opened].sort(
					(a, b) => a.rowidSpanLeft - b.rowidSpanLeft,
				);
				for (const [index, table] of order.entries())
					await table.run(
						deadline === undefined
							? undefined
							: clock() + (deadline - clock()) / (order.length - index),
						pacedRead,
					);
			} catch (reason) {
				failure ??= { reason };
			}
			return opened.map(({ result }) => result);
		}),
	);
	if (failure) throw failure.reason;
	return perDatabase.flat();
}
