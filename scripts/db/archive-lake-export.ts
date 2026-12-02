/**
 * Paced, read-only export of D1 rows that never reach the EU `d1-archive`:
 * history rows still in the logs databases (including MCP telemetry written
 * there directly before the Logpush cutover) and main `work_events`.
 *
 * Each source table is read in `rowid` order after a cursor kept in the lake
 * bucket, 500 rows per statement with a pause between pages. Every page is
 * written in the archive chunk format under `d1-export/v1/<table>/<binding>/`
 * and read back before the cursor moves, so a crash repeats the page and
 * rewrites identical keys. `archive-lake.ts` converts these chunks exactly as
 * it converts archive chunks.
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

export interface ExportStore {
	binding: string;
	read: HistoryRead;
}

export interface ExportCursor {
	binding: string;
	table: string;
	after: number;
	updatedAt: string;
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
		const highWater = await reader.highWater(table);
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
			const rows = await reader.sequencePage(table, {
				after: result.after,
				highWater,
			});
			if (!rows.length) break;
			let previous = result.after;
			for (const row of rows) {
				const id = row.__rowid;
				if (
					typeof id !== "number" ||
					!Number.isSafeInteger(id) ||
					id <= previous
				)
					throw new Error(`Export pagination did not advance: ${tableName}`);
				if (typeof row.id !== "string" || !row.id)
					throw new Error(`Export row has no id: ${tableName}`);
				previous = id;
			}
			const tediOwners =
				tableName === "tedi_usage_events"
					? await mainReader.tediOrganizations([
							...new Set(rows.map((row) => String(row.tedi_id))),
						])
					: null;
			const groups = new Map<string, HistoryRow[]>();
			for (const row of rows) {
				const owner = tediOwners
					? (tediOwners.get(String(row.tedi_id)) ?? UNATTRIBUTED_OWNER)
					: typeof row[table.owner] === "string" && row[table.owner]
						? String(row[table.owner])
						: PLATFORM_OWNER;
				const group = groups.get(owner) ?? [];
				group.push(row);
				groups.set(owner, group);
				const day = rowTime(table, row)!.slice(0, 10);
				result.days[day] = (result.days[day] ?? 0) + 1;
			}
			for (const [owner, group] of groups) {
				const bytes = gzipSync(
					`${group.map((row) => JSON.stringify(row)).join("\n")}\n`,
				);
				await putVerified(
					bucket,
					exportChunkKey(tableName, store.binding, owner, group, sha256(bytes)),
					bytes,
				);
				result.objects++;
			}
			result.after = previous;
			result.rows += rows.length;
			await putVerified(
				bucket,
				cursorKey,
				utf8.encode(
					JSON.stringify({
						binding: store.binding,
						table: tableName,
						after: previous,
						updatedAt: now().toISOString(),
					} satisfies ExportCursor),
				),
			);
			if (rows.length < 500) break;
		}
		results.push(result);
	}
	return results;
}
