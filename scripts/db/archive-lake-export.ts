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
import { type HistoryBucket, rowTime, sha256 } from "./history-export";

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

// Drain in-flight requests on failure before replay removes its temporary files.
export async function mapLakeObjects<T, R>(
	items: readonly T[],
	handle: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = [];
	const batchSize = 16;
	for (let i = 0; i < items.length; i += batchSize) {
		const batch = await Promise.allSettled(
			items.slice(i, i + batchSize).map(handle),
		);
		for (const result of batch) {
			if (result.status === "rejected") throw result.reason;
			results.push(result.value);
		}
	}
	return results;
}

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
	stoppedBy: "done" | "page_budget";
}

function historyTable(name: string): HistoryTable {
	const table = HISTORY_TABLES.find((entry) => entry.table === name);
	if (!table) throw new Error(`Unknown history table ${name}`);
	return table;
}

export function exportChunkKey(
	table: string,
	binding: string,
	owner: string,
	rows: HistoryRow[],
	digest: string,
) {
	const day = rowTime(historyTable(table), rows[0]!)!.slice(0, 10);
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
		const day = rowTime(table, row)!.slice(0, 10);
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
	pauseMs?: number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => Date;
}): Promise<ExportTableResult[]> {
	const { main, logs, bucket } = params;
	const sleep = params.sleep ?? ((ms: number) => Bun.sleep(ms));
	const now = params.now ?? (() => new Date());
	if (
		main.binding !== "DB" ||
		logs.some((s) => !/^LOGS_DB(_\d+)?$/.test(s.binding))
	)
		throw new Error("Export reads DB and LOGS_DB bindings only");
	const mainReader = createHistoryReader(main.read);
	const sources = [
		...logs.flatMap((store) =>
			LOGS_EXPORT_TABLES.map((table) => ({ store, table: table as string })),
		),
		...MAIN_EXPORT_TABLES.map((table) => ({
			store: main,
			table: table as string,
		})),
	];
	const results: ExportTableResult[] = [];
	for (const { store, table: tableName } of sources) {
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
		};
		for (let page = 0; ; page++) {
			if (page >= params.maxPages) {
				result.stoppedBy = "page_budget";
				break;
			}
			if (page > 0) await sleep(params.pauseMs ?? EXPORT_PAGE_PAUSE_MS);
			if (!pending) {
				const rows = await reader.sequencePage(table, {
					after: result.after,
					highWater,
				});
				if (!rows.length) break;
				pending = await preparePage(
					table,
					store.binding,
					rows,
					result.after,
					mainReader,
				);
				await saveCursor(result.after, pending);
			}
			await mapLakeObjects(pending.chunks, async ({ key, base64 }) => {
				const bytes = Buffer.from(base64, "base64");
				if (!key.endsWith(`-${sha256(bytes)}.ndjson.gz`))
					throw new Error(`Invalid pending export chunk: ${key}`);
				await putVerified(bucket, key, bytes);
			});
			await saveCursor(pending.after);
			result.after = pending.after;
			result.rows += pending.rows;
			result.objects += pending.chunks.length;
			for (const [day, count] of Object.entries(pending.days))
				result.days[day] = (result.days[day] ?? 0) + count;
			pending = undefined;
			if (result.after >= highWater) break;
		}
		results.push(result);
	}
	return results;
}
