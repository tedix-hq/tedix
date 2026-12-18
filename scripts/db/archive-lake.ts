#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { S3Client, SQL } from "bun";
import { Database } from "bun:sqlite";
import {
	HISTORY_TABLES,
	type HistoryRow,
} from "@tedix/db/queries/history-export";
import { decodeParquet } from "@tedix/db/utils/parquet";
import { encodeParquet } from "@tedix/db/utils/parquet-encode";
import type { ParquetColumnSpec } from "@tedix/db/utils/parquet-schema";
import {
	archiveKeys,
	createHistoryBucket,
	d1RestReader,
	decodeArchiveRows,
	type HistoryBucket,
	parseD1Targets,
	resend,
	rowTime,
	sha256,
} from "./history-export";
import {
	auditTimestampSeconds,
	EXPORT_PREFIX,
	exportD1ToLake,
	type ExportStore,
	type LakeLog,
	mapLakeObjects,
	monotonicMs,
	stderrLog,
} from "./archive-lake-export";
import {
	createLakeReplayReader,
	expectedLakeBindings,
	replayArchiveLake,
} from "./archive-lake-replay";

const LAKE = "lake/v1";
const commonColumns: ParquetColumnSpec[] = [
	{ name: "id", type: "string" },
	{ name: "archive_owner", type: "string" },
	// "d1-archive", or the D1 binding a paced export read the row from.
	{ name: "source_store", type: "string" },
	{ name: "__rowid", type: "int64" },
	{ name: "raw_json", type: "string" },
];
const tableColumns = {
	tedi_call_costs: [
		{ name: "org_id", type: "string" },
		{ name: "tedi_id", type: "string" },
		{ name: "model", type: "string" },
		{ name: "snapshot_at", type: "string" },
		{ name: "gateway_log_id", type: "string" },
		{ name: "data_quality", type: "string" },
		{ name: "estimated_cost_usd", type: "double" },
	],
	audit_events: [
		{ name: "action", type: "string" },
		{ name: "timestamp", type: "int64" },
	],
	tedi_usage_events: [
		{ name: "tedi_id", type: "string" },
		{ name: "event_type", type: "string" },
		{ name: "created_at", type: "string" },
	],
	work_events: [
		{ name: "work_item_id", type: "string" },
		{ name: "event_type", type: "string" },
		{ name: "occurred_at", type: "string" },
	],
} satisfies Record<string, ParquetColumnSpec[]>;
type TableName = keyof typeof tableColumns;
const tables = Object.keys(tableColumns) as TableName[];
const utf8 = new TextEncoder();

interface PartitionReceipt {
	day: string;
	key: string;
	parquetSha256: string;
	archiveRows: number;
	parquetRows: number;
	minRowid: number | null;
	maxRowid: number | null;
}

interface RejectReceipt {
	key: string;
	sha256: string;
	rows: number;
}

export interface ChunkReceipt {
	sourceKey: string;
	sourceSha256: string;
	rowidRanges?: RowidRange[];
	partitions: PartitionReceipt[];
	reject?: RejectReceipt;
}
type RowidRange = [first: number, last: number];

/** Verified receipts by table and source key, from a previous run. */
export type SourceIndex = Map<string, Map<string, ChunkReceipt>>;

export interface TableStats {
	table: string;
	sourceObjects: number;
	listMs: number;
	reusedFromIndex: number;
	receiptReads: number;
	receiptMs: number;
	converted: number;
	convertedRows: number;
	convertMs: number;
	chunkMs: { p50: number; p95: number; max: number; slowestKey: string | null };
	elapsedMs: number;
}

/** Default wall-clock budget for the paced D1 export in one run. */
const DEFAULT_EXPORT_BUDGET_MINUTES = 60;

type Source = Pick<HistoryBucket, "get" | "list">;
type Destination = Pick<HistoryBucket, "get" | "put" | "list"> & {
	readJson<T>(key: string): Promise<T | null>;
};

// ID-keyed d1-archive chunks carry no __rowid; their rows are identified by id.
function optionalRowId(row: HistoryRow): number | null {
	return row.__rowid === undefined || row.__rowid === null ? null : rowId(row);
}

function rowId(row: HistoryRow): number {
	const id = row.__rowid;
	if (typeof id !== "number" || !Number.isSafeInteger(id))
		throw new Error("Missing or invalid archive rowid");
	return id;
}

/** The SHA-256 a source key commits to; null for the oldest retention keys. */
function archiveKeyDigest(key: string): string | null {
	return /-([a-f0-9]{64})\.ndjson\.gz$/.exec(key)?.[1] ?? null;
}

function compactRowids(rowids: Set<number>): RowidRange[] {
	const ranges: RowidRange[] = [];
	for (const id of [...rowids].sort((a, b) => a - b)) {
		const last = ranges.at(-1);
		if (last && last[1] + 1 === id) last[1] = id;
		else ranges.push([id, id]);
	}
	return ranges;
}

async function convertChunk(
	source: Source,
	destination: Destination,
	tableName: TableName,
	sourceKey: string,
	checkPacedRanges: (ranges: RowidRange[], rows: number) => void,
	previousDigest?: string,
): Promise<ChunkReceipt> {
	const table = HISTORY_TABLES.find((entry) => entry.table === tableName)!;
	const archivePrefix = `d1-archive/v1/${tableName}/`;
	const exportPrefix = `${EXPORT_PREFIX}/${tableName}/`;
	let store: string | undefined;
	let path: string[] = [];
	if (sourceKey.startsWith(archivePrefix)) {
		store = "d1-archive";
		path = sourceKey.slice(archivePrefix.length).split("/");
	} else if (sourceKey.startsWith(exportPrefix))
		[store, ...path] = sourceKey.slice(exportPrefix.length).split("/");
	// Retention keys before 4 Nov 2026 have no organization segment.
	if (
		!store ||
		!/^(d1-archive|DB|LOGS_DB(_\d+)?)$/.test(store) ||
		!(path.length === 3 || (store === "d1-archive" && path.length === 2))
	)
		throw new Error(`Unexpected lake source key: ${sourceKey}`);
	const fileName = path.at(-1)!;
	const owner = path.length === 3 ? decodeURIComponent(path[0]!) : null;
	if (owner === null && table.indirect)
		throw new Error(
			`Archive key without an organization for ${tableName}: ${sourceKey}`,
		);
	const input = await source.get(sourceKey);
	const sourceSha256 = sha256(input);
	const keyDigest = archiveKeyDigest(sourceKey);
	if (
		(keyDigest !== null && keyDigest !== sourceSha256) ||
		(previousDigest !== undefined && previousDigest !== sourceSha256)
	)
		throw new Error(`Archive digest mismatch: ${sourceKey}`);
	const rows = decodeArchiveRows(input);
	const first = rows[0];
	const last = rows.at(-1);
	if (!first || !last || owner === "")
		throw new Error(`Invalid archive chunk key or endpoint IDs: ${sourceKey}`);
	const suffix = `-${sourceSha256}.ndjson.gz`;
	const idName = `${encodeURIComponent(String(first.id))}-${encodeURIComponent(String(last.id))}${suffix}`;
	const rowidName =
		optionalRowId(first) !== null && optionalRowId(last) !== null
			? `${optionalRowId(first)}-${optionalRowId(last)}`
			: null;
	// Retention keys, oldest first: <rowid>-<rowid> without a digest (before
	// 21 Nov 2026), then with one (until 28 Nov), then IDs with a digest, and
	// since 1 Dec sha256-<digest> when the ID key would exceed 1,024 bytes.
	const validName =
		owner === null
			? rowidName !== null && fileName === `${rowidName}.ndjson.gz`
			: fileName === idName ||
				(store === "d1-archive" &&
					((rowidName !== null &&
						(fileName === `${rowidName}${suffix}` ||
							fileName === `${rowidName}.ndjson.gz`)) ||
						(sourceKey.length - fileName.length + idName.length > 1_024 &&
							fileName === `sha256${suffix}`)));
	if (!validName)
		throw new Error(`Invalid archive chunk key or endpoint IDs: ${sourceKey}`);
	const ownerOf = (row: HistoryRow) => {
		// Both writers file rows with no owner value under this archive owner.
		const value = row[table.owner];
		return typeof value === "string" && value ? value : "_platform";
	};

	const days = new Map<
		string,
		{ row: HistoryRow; auditSeconds: number | null }[]
	>();
	const rejected: HistoryRow[] = [];
	const rowids = new Set<number>();
	const rowKeys = new Set<string>();
	for (const row of rows) {
		if (!table.indirect && owner !== null && ownerOf(row) !== owner)
			throw new Error(`Archive tenant mismatch: ${sourceKey}`);
		const id = store === "d1-archive" ? optionalRowId(row) : rowId(row);
		if (typeof row.id !== "string" || rowKeys.has(row.id))
			throw new Error(`Invalid archive row identity: ${sourceKey}`);
		rowKeys.add(row.id);
		if (id !== null) {
			if (rowids.has(id))
				throw new Error(`Invalid archive row identity: ${sourceKey}`);
			rowids.add(id);
		}
		let auditSeconds: number | null = null;
		let time: string;
		if (tableName === "audit_events") {
			auditSeconds = auditTimestampSeconds(row.timestamp);
			if (auditSeconds === null) {
				rejected.push(row);
				continue;
			}
			time = new Date(auditSeconds * 1000).toISOString();
		} else {
			time = rowTime(table, row)!;
		}
		const day = time.slice(0, 10);
		const partition = days.get(day) ?? [];
		partition.push({ row, auditSeconds });
		days.set(day, partition);
	}

	const rowidRanges =
		store === "d1-archive" ? undefined : compactRowids(rowids);
	if (rowidRanges) checkPacedRanges(rowidRanges, rows.length);
	const partitions: PartitionReceipt[] = [];
	const columns = [...commonColumns, ...tableColumns[tableName]];
	const sourceRef = sha256(utf8.encode(sourceKey));
	for (const [day, partition] of days) {
		const projected = partition.map(({ row, auditSeconds }) => {
			const values = Object.fromEntries(
				tableColumns[tableName].map(({ name, type }) => {
					const value =
						name === "timestamp" && tableName === "audit_events"
							? auditSeconds
							: (row[name] ?? null);
					if (
						value === null ||
						(type === "string" && typeof value === "string")
					)
						return [name, value] as const;
					if (
						type !== "string" &&
						typeof value === "number" &&
						(type === "int64"
							? Number.isSafeInteger(value)
							: Number.isFinite(value))
					)
						return [name, value] as const;
					throw new Error(`Invalid ${tableName}.${name} in ${sourceKey}`);
				}),
			);
			return {
				...values,
				id: String(row.id),
				archive_owner: owner ?? ownerOf(row),
				source_store: store,
				__rowid: optionalRowId(row),
				raw_json: JSON.stringify(row),
			};
		});
		const key = `${LAKE}/${tableName}/day=${day}/${sourceRef}.parquet`;
		const bytes = encodeParquet(columns, projected, {
			sourceKey,
			sourceSha256,
		});
		const parquetSha256 = sha256(bytes);
		await destination.put(key, bytes);
		const stored = await destination.get(key);
		if (sha256(stored) !== parquetSha256)
			throw new Error(`Parquet read-back digest mismatch: ${key}`);
		const decoded = decodeParquet(stored).rows;
		if (
			decoded.length !== projected.length ||
			decoded.some(
				(row, i) =>
					row.__rowid !== projected[i]!.__rowid ||
					row.raw_json !== projected[i]!.raw_json,
			)
		)
			throw new Error(`Parquet read-back row mismatch: ${key}`);
		const ids = projected.flatMap((row) =>
			row.__rowid === null ? [] : [row.__rowid],
		);
		partitions.push({
			day,
			key,
			parquetSha256,
			archiveRows: partition.length,
			parquetRows: decoded.length,
			minRowid: ids.length ? Math.min(...ids) : null,
			maxRowid: ids.length ? Math.max(...ids) : null,
		});
	}
	let reject: RejectReceipt | undefined;
	if (rejected.length) {
		const bytes = gzipSync(
			`${rejected.map((row) => JSON.stringify(row)).join("\n")}\n`,
		);
		const digest = sha256(bytes);
		const key = `${LAKE}/_rejects/${tableName}/${sourceRef}-${digest}.ndjson.gz`;
		await destination.put(key, bytes);
		if (sha256(await destination.get(key)) !== digest)
			throw new Error(`Reject read-back digest mismatch: ${key}`);
		reject = { key, sha256: digest, rows: rejected.length };
	}
	return {
		sourceKey,
		sourceSha256,
		partitions,
		rowidRanges,
		reject,
	};
}

function receiptRows(receipt: ChunkReceipt): number {
	return receipt.partitions.reduce(
		(count, part) => count + part.archiveRows,
		receipt.reject?.rows ?? 0,
	);
}

/**
 * Convert archive chunks from the EU archive bucket and paced-export chunks
 * already in the lake bucket. Day totals are kept per source store, so
 * archive and logs copies of one row are counted against their own source.
 */
export async function exportArchiveLake(
	archive: Source,
	destination: Destination,
	options: {
		/** Receipts from the last run's source index, by table and source key. */
		previous?: SourceIndex;
		/** Receives every receipt this run counted, for the next source index. */
		receipts?: Map<string, ChunkReceipt[]>;
		/** Receives per-table timings and counts. */
		stats?: TableStats[];
		log?: LakeLog;
		clock?: () => number;
	} = {},
) {
	const log = options.log ?? (() => {});
	const clock = options.clock ?? monotonicMs;
	const totals = [];
	for (const table of tables) {
		const tableStarted = clock();
		const counted: ChunkReceipt[] = [];
		options.receipts?.set(table, counted);
		const previous = options.previous?.get(table);
		const days = new Map<
			string,
			{ day: string; store: string; archiveRows: number; parquetRows: number }
		>();
		using rangeIndex = new Database(":memory:");
		rangeIndex.run(
			"CREATE TABLE ranges (store TEXT, first INTEGER, last INTEGER, PRIMARY KEY (store, first))",
		);
		const predecessor = rangeIndex.query<{ last: number }, [string, number]>(
			"SELECT last FROM ranges WHERE store = ? AND first <= ? ORDER BY first DESC LIMIT 1",
		);
		const insertRange = rangeIndex.query("INSERT INTO ranges VALUES (?, ?, ?)");
		const checkRanges = (
			store: string,
			key: string,
			ranges: RowidRange[],
			rows: number,
		) => {
			let covered = 0;
			for (const [first, last] of ranges) {
				if (
					!Number.isSafeInteger(first) ||
					!Number.isSafeInteger(last) ||
					first > last
				)
					throw new Error(`Invalid export rowid range: ${key}`);
				const prev = predecessor.get(store, last);
				if (prev && prev.last >= first)
					throw new Error(
						`Duplicate paced export rowid for ${table}/${store}: ${first}-${last}`,
					);
				insertRange.run(store, first, last);
				covered += last - first + 1;
			}
			if (covered !== rows)
				throw new Error(`Export rowid count mismatch: ${key}`);
		};
		let sourceObjects = 0;
		const files: (PartitionReceipt & { store: string })[] = [];
		const rejects: (RejectReceipt & { sourceKey: string; store: string })[] =
			[];
		let rejectedRows = 0;
		const listStarted = clock();
		const keys = [
			...(await Array.fromAsync(
				archiveKeys(archive, `d1-archive/v1/${table}/`),
				(key) => ({ key, source: archive }),
			)),
			...(await Array.fromAsync(
				archiveKeys(destination, `${EXPORT_PREFIX}/${table}/`),
				(key) => ({ key, source: destination as Source }),
			)),
		];
		const stats: TableStats = {
			table,
			sourceObjects: keys.length,
			listMs: Math.round(clock() - listStarted),
			reusedFromIndex: 0,
			receiptReads: 0,
			receiptMs: 0,
			converted: 0,
			convertedRows: 0,
			convertMs: 0,
			chunkMs: { p50: 0, p95: 0, max: 0, slowestKey: null },
			elapsedMs: 0,
		};
		log(
			`convert ${table} listed objects=${keys.length} listMs=${stats.listMs} indexed=${previous?.size ?? 0}`,
		);
		const countReceipt = (store: string, receipt: ChunkReceipt) => {
			sourceObjects++;
			counted.push(receipt);
			if (receipt.reject) {
				rejects.push({
					...receipt.reject,
					sourceKey: receipt.sourceKey,
					store,
				});
				rejectedRows += receipt.reject.rows;
			}
			for (const part of receipt.partitions) {
				files.push({ ...part, store });
				const id = `${part.day}/${store}`;
				const day = days.get(id) ?? {
					day: part.day,
					store,
					archiveRows: 0,
					parquetRows: 0,
				};
				day.archiveRows += part.archiveRows;
				day.parquetRows += part.parquetRows;
				days.set(id, day);
			}
		};
		const receiptStarted = clock();
		const entries = await mapLakeObjects(keys, async ({ key, source }) => {
			const paced = key.startsWith(`${EXPORT_PREFIX}/`);
			const store = paced ? key.split("/")[3]! : "d1-archive";
			const chunk = sha256(utf8.encode(key));
			const receiptKey = `${LAKE}/_sources/${table}/${chunk}.json`;
			// The index holds the same verified receipts; it saves one read each.
			let receipt = previous?.get(key) ?? null;
			if (receipt) stats.reusedFromIndex++;
			else {
				stats.receiptReads++;
				const readStarted = clock();
				receipt = await destination.readJson<ChunkReceipt>(receiptKey);
				log(
					`convert ${table} receipt chunk=${chunk} elapsedMs=${Math.round(clock() - readStarted)} found=${receipt !== null} rows=${receipt ? receiptRows(receipt) : 0}`,
				);
			}
			return { chunk, key, source, paced, store, receiptKey, receipt };
		});
		stats.receiptMs = Math.round(clock() - receiptStarted);
		log(
			`convert ${table} receipts reusedFromIndex=${stats.reusedFromIndex} receiptReads=${stats.receiptReads} receiptMs=${stats.receiptMs}`,
		);
		const pending = [];
		// Check already published chunks before writing any new Parquet files.
		for (const {
			chunk,
			key,
			source,
			paced,
			store,
			receiptKey,
			receipt,
		} of entries) {
			if (!receipt || (paced && !receipt.rowidRanges)) {
				pending.push({ chunk, key, source, store, receiptKey });
				continue;
			}
			// A key without a digest is pinned by the receipt of its first conversion.
			const keyDigest = archiveKeyDigest(key);
			if (
				receipt.sourceKey !== key ||
				!/^[a-f0-9]{64}$/.test(receipt.sourceSha256) ||
				(keyDigest !== null && keyDigest !== receipt.sourceSha256) ||
				(!receipt.partitions.length && !receipt.reject) ||
				receipt.partitions.some((part) => part.archiveRows !== part.parquetRows)
			)
				throw new Error(`Invalid lake source receipt: ${receiptKey}`);
			// Old conversion could interpret milliseconds as seconds, producing
			// a truncated extended-year partition that replay cannot read.
			if (
				table === "audit_events" &&
				receipt.partitions.some(
					(part) => part.day.startsWith("+") || part.day.startsWith("-"),
				)
			) {
				pending.push({
					chunk,
					key,
					source,
					store,
					receiptKey,
					previousDigest: receipt.sourceSha256,
				});
				continue;
			}
			if (paced)
				checkRanges(store, key, receipt.rowidRanges!, receiptRows(receipt));
			countReceipt(store, receipt);
		}
		const convertStarted = clock();
		const chunkTimes: { key: string; ms: number }[] = [];
		const converted = await mapLakeObjects(
			pending,
			async ({ chunk, key, source, store, receiptKey, previousDigest }) => {
				const chunkStarted = clock();
				const receipt = await convertChunk(
					source,
					destination,
					table,
					key,
					(ranges, rows) => checkRanges(store, key, ranges, rows),
					previousDigest,
				);
				const writeStarted = clock();
				await destination.put(receiptKey, utf8.encode(JSON.stringify(receipt)));
				const finished = clock();
				const ms = finished - chunkStarted;
				const rows = receiptRows(receipt);
				chunkTimes.push({ key, ms });
				stats.convertedRows += rows;
				log(
					`convert ${table} chunk=${chunk} elapsedMs=${Math.round(ms)} conversionMs=${Math.round(writeStarted - chunkStarted)} receiptWriteMs=${Math.round(finished - writeStarted)} rows=${rows} partitions=${receipt.partitions.length}`,
				);
				if (chunkTimes.length % 1000 === 0)
					log(
						`convert ${table} progress converted=${chunkTimes.length}/${pending.length} rows=${stats.convertedRows} elapsedMs=${Math.round(clock() - convertStarted)}`,
					);
				return { store, receipt };
			},
		);
		for (const { store, receipt } of converted) countReceipt(store, receipt);
		stats.converted = converted.length;
		stats.convertMs = Math.round(clock() - convertStarted);
		chunkTimes.sort((a, b) => a.ms - b.ms);
		const at = (q: number) =>
			Math.round(
				chunkTimes[
					Math.min(chunkTimes.length - 1, Math.floor(q * chunkTimes.length))
				]?.ms ?? 0,
			);
		stats.chunkMs = {
			p50: at(0.5),
			p95: at(0.95),
			max: at(1),
			slowestKey: chunkTimes.at(-1)?.key ?? null,
		};
		stats.elapsedMs = Math.round(clock() - tableStarted);
		options.stats?.push(stats);
		log(
			`convert ${table} done sourceObjects=${sourceObjects} rejectedRows=${rejectedRows} converted=${stats.converted} convertedRows=${stats.convertedRows} convertMs=${stats.convertMs} chunkMsP50=${stats.chunkMs.p50} chunkMsP95=${stats.chunkMs.p95} chunkMsMax=${stats.chunkMs.max} elapsedMs=${stats.elapsedMs}`,
		);
		totals.push({
			table,
			sourceObjects,
			files,
			rejectedRows,
			rejects,
			days: [...days.values()].sort(
				(a, b) => a.day.localeCompare(b.day) || a.store.localeCompare(b.store),
			),
		});
	}
	return totals;
}

type WorkCompletion = {
	org_id: string;
	work_item_id: string;
	occurred_at: string;
};
const workCompletionColumns = [
	{ name: "org_id", type: "string" },
	{ name: "work_item_id", type: "string" },
	{ name: "occurred_at", type: "string" },
] satisfies (ParquetColumnSpec & { name: keyof WorkCompletion })[];

export async function publishWorkCompletions(
	rows: WorkCompletion[],
	bucket: Pick<HistoryBucket, "get" | "put">,
) {
	const bytes = encodeParquet(workCompletionColumns, rows);
	const digest = sha256(bytes);
	const key = `${LAKE}/work-completions/postgres/${digest}.parquet`;
	const decoded = decodeParquet(bytes).rows;
	if (
		decoded.length !== rows.length ||
		decoded.some((row, i) =>
			workCompletionColumns.some(({ name }) => row[name] !== rows[i]![name]),
		)
	)
		throw new Error("Postgres Work completion snapshot row mismatch");
	await bucket.put(key, bytes);
	if (sha256(await bucket.get(key)) !== digest)
		throw new Error(
			"Postgres Work completion snapshot read-back digest mismatch",
		);
	return { key, rows: rows.length, parquetSha256: digest };
}

async function exportPostgresWorkCompletions(
	url: string,
	bucket: HistoryBucket,
) {
	const client = new SQL(url, { adapter: "postgres", max: 1 });
	try {
		const rows = await client.begin("read only", async (tx) => {
			const [replica] = await tx<{ in_recovery: boolean }[]>`
				select pg_is_in_recovery() as in_recovery
			`;
			if (!replica?.in_recovery)
				throw new Error(
					"LAKE_WORK_POSTGRES_READ_URL must target a Postgres standby",
				);
			// A full statement snapshot also captures transactions that commit
			// late with a sequence below the previous night's maximum.
			return await tx<WorkCompletion[]>`
				select org_id, work_item_id, occurred_at
				from archive_lake.work_completions
			`;
		});
		return await publishWorkCompletions(rows, bucket);
	} finally {
		await client.close();
	}
}

const VERIFIED_SOURCE_INDEX_POINTER = `${LAKE}/_source_index/latest-verified.json`;
const LEGACY_SOURCE_INDEX_POINTER = `${LAKE}/_source_index/latest.json`;

interface SourceIndexRun {
	manifestKey: string;
	manifestSha256: string;
	completedAt: string;
}

interface SourceIndexPointer extends SourceIndexRun {
	tables: Record<string, { key: string; sha256: string; sources: number }>;
}

/**
 * Read the source index from the last successful replay. Any missing, unreadable or
 * mismatched part leaves that table to read per-object receipts instead.
 */
export async function loadSourceIndex(
	bucket: Pick<Destination, "get" | "put" | "readJson">,
	log: LakeLog,
	replayLegacy?: (run: SourceIndexRun) => Promise<void>,
): Promise<SourceIndex> {
	const index: SourceIndex = new Map();
	let pointer: SourceIndexPointer | null;
	try {
		pointer = await bucket.readJson<SourceIndexPointer>(
			VERIFIED_SOURCE_INDEX_POINTER,
		);
		if (!pointer && replayLegacy) {
			const legacy = await bucket.readJson<SourceIndexPointer>(
				LEGACY_SOURCE_INDEX_POINTER,
			);
			if (legacy) {
				log(`Replaying legacy source index manifest ${legacy.manifestKey}`);
				await replayLegacy(legacy);
				await writeVerifiedSourceIndexPointer(bucket, legacy);
				pointer = legacy;
			}
		}
	} catch (error) {
		log(`source index unreadable, reading receipts instead: ${error}`);
		return index;
	}
	if (!pointer) {
		log("no source index yet, reading receipts");
		return index;
	}
	for (const table of tables) {
		const entry = pointer.tables?.[table];
		if (!entry) continue;
		try {
			const bytes = await bucket.get(entry.key);
			if (sha256(bytes) !== entry.sha256)
				throw new Error("digest does not match the pointer");
			const body = JSON.parse(new TextDecoder().decode(bytes)) as {
				table: string;
				receipts: ChunkReceipt[];
			};
			if (body.table !== table || body.receipts.length !== entry.sources)
				throw new Error("table or receipt count does not match the pointer");
			index.set(
				table,
				new Map(body.receipts.map((receipt) => [receipt.sourceKey, receipt])),
			);
		} catch (error) {
			log(`source index for ${table} not used: ${error}`);
		}
	}
	log(
		`source index from ${pointer.manifestKey}: ${[...index].map(([table, receipts]) => `${table}=${receipts.size}`).join(" ")}`,
	);
	return index;
}

/**
 * Publish this run's receipts as one index object per table, then move the
 * pointer after the run passed read-only replay.
 */
export async function publishSourceIndex(
	bucket: Pick<HistoryBucket, "get" | "put">,
	run: SourceIndexRun & { replay: "passed" },
	receipts: Map<string, ChunkReceipt[]>,
) {
	const runId = run.manifestKey
		.split("/")
		.at(-1)!
		.replace(/\.json$/, "");
	const pointer: SourceIndexPointer = {
		manifestKey: run.manifestKey,
		manifestSha256: run.manifestSha256,
		completedAt: run.completedAt,
		tables: {},
	};
	for (const [table, list] of receipts) {
		const key = `${LAKE}/_source_index/${runId}/${table}.json`;
		const bytes = utf8.encode(JSON.stringify({ table, receipts: list }));
		const digest = sha256(bytes);
		await bucket.put(key, bytes);
		if (sha256(await bucket.get(key)) !== digest)
			throw new Error(`Source index read-back digest mismatch: ${key}`);
		pointer.tables[table] = { key, sha256: digest, sources: list.length };
	}
	await writeVerifiedSourceIndexPointer(bucket, pointer);
}

async function writeVerifiedSourceIndexPointer(
	bucket: Pick<HistoryBucket, "get" | "put">,
	pointer: SourceIndexPointer,
) {
	const bytes = utf8.encode(JSON.stringify(pointer));
	await bucket.put(VERIFIED_SOURCE_INDEX_POINTER, bytes);
	if (sha256(await bucket.get(VERIFIED_SOURCE_INDEX_POINTER)) !== sha256(bytes))
		throw new Error("Source index pointer read-back digest mismatch");
}

function required(name: string) {
	const value = process.env[name];
	if (!value) throw new Error(`Set ${name} from the authorized installation`);
	return value;
}

async function main() {
	const args = Bun.argv.slice(2);
	const partial = args.length === 1 && args[0] === "--partial";
	if (args.length && !partial)
		throw new Error("Usage: bun scripts/db/archive-lake.ts [--partial]");
	const startedAt = new Date().toISOString();
	const log = stderrLog;
	const phases: { exportMs?: number; reconcileMs?: number } = {};
	const sourceCommit = partial
		? process.env.LAKE_SOURCE_COMMIT
		: required("LAKE_SOURCE_COMMIT");
	if (sourceCommit !== undefined && !/^[a-f0-9]{40}$/.test(sourceCommit))
		throw new Error("LAKE_SOURCE_COMMIT must be the full source commit SHA");
	const postgresUrl = partial
		? process.env.LAKE_WORK_POSTGRES_READ_URL
		: required("LAKE_WORK_POSTGRES_READ_URL");
	const d1 = partial
		? process.env.LAKE_EXPORT_D1_DATABASES
		: required("LAKE_EXPORT_D1_DATABASES");
	const targets = d1 ? parseD1Targets("LAKE_EXPORT_D1_DATABASES", d1) : null;
	const expectedBindings = partial
		? null
		: expectedLakeBindings.parse(
				required("LAKE_EXPECTED_D1_BINDINGS")
					.split(",")
					.map((binding) => binding.trim()),
			);
	if (
		expectedBindings &&
		(!targets ||
			Object.keys(targets).length !== expectedBindings.length ||
			expectedBindings.some((binding) => !Object.hasOwn(targets, binding)))
	)
		throw new Error(
			"LAKE_EXPORT_D1_DATABASES must match the approved LAKE_EXPECTED_D1_BINDINGS",
		);
	const account = required("CLOUDFLARE_ACCOUNT_ID");
	if (!/^[a-f0-9]{32}$/.test(account))
		throw new Error("Invalid Cloudflare account ID");
	const archive = required("LAKE_ARCHIVE_BUCKET");
	const lake = required("LAKE_PARQUET_BUCKET");
	if (archive === lake)
		throw new Error("Use separate EU archive and lake buckets");
	const endpoint = `https://${account}.eu.r2.cloudflarestorage.com`;
	const source = new S3Client({
		bucket: archive,
		endpoint,
		region: "auto",
		accessKeyId: required("LAKE_ARCHIVE_ACCESS_KEY_ID"),
		secretAccessKey: required("LAKE_ARCHIVE_SECRET_ACCESS_KEY"),
	});
	const destination = new S3Client({
		bucket: lake,
		endpoint,
		region: "auto",
		accessKeyId: required("LAKE_PARQUET_ACCESS_KEY_ID"),
		secretAccessKey: required("LAKE_PARQUET_SECRET_ACCESS_KEY"),
	});
	const replayReader = partial ? null : createLakeReplayReader(account, lake);
	const bucket = createHistoryBucket(destination);
	const lakeBucket = {
		...bucket,
		readJson: <T>(key: string) =>
			resend(async () => {
				const file = destination.file(key);
				return (await file.exists()) ? ((await file.json()) as T) : null;
			}),
	};
	let exports = null;
	if (targets) {
		const apiToken = required("LAKE_EXPORT_D1_API_TOKEN");
		const store = (binding: string): ExportStore => ({
			binding,
			read: d1RestReader({
				accountId: account,
				apiToken,
				databaseId: targets[binding]!,
				binding,
				caller: "scripts/db/archive-lake.ts",
			}),
		});
		if (!targets.DB || !targets.LOGS_DB)
			throw new Error("LAKE_EXPORT_D1_DATABASES needs DB and LOGS_DB");
		const maxPages = Number(process.env.LAKE_EXPORT_MAX_PAGES ?? 2000);
		if (!Number.isSafeInteger(maxPages) || maxPages < 1)
			throw new Error("LAKE_EXPORT_MAX_PAGES must be a positive integer");
		const budgetMinutes = Number(
			process.env.LAKE_EXPORT_TIME_BUDGET_MINUTES ??
				DEFAULT_EXPORT_BUDGET_MINUTES,
		);
		if (!Number.isSafeInteger(budgetMinutes) || budgetMinutes < 1)
			throw new Error(
				"LAKE_EXPORT_TIME_BUDGET_MINUTES must be a positive integer",
			);
		log(
			`Starting paced D1 export maxPages=${maxPages} timeBudgetMinutes=${budgetMinutes}`,
		);
		const exportStarted = monotonicMs();
		exports = await exportD1ToLake({
			main: store("DB"),
			logs: Object.keys(targets)
				.filter((binding) => binding !== "DB")
				.sort()
				.map(store),
			bucket: lakeBucket,
			maxPages,
			timeBudgetMs: budgetMinutes * 60_000,
			log,
		});
		phases.exportMs = Math.round(monotonicMs() - exportStarted);
		log(`Paced D1 export finished elapsedMs=${phases.exportMs}`);
	}
	log("Reconciling archive chunks and Parquet receipts");
	const reconcileStarted = monotonicMs();
	const previous = await loadSourceIndex(
		lakeBucket,
		log,
		replayReader && expectedBindings
			? async ({ manifestKey, manifestSha256 }) => {
					const bytes = new Uint8Array(
						await resend(() => replayReader.read(manifestKey).arrayBuffer()),
					);
					if (sha256(bytes) !== manifestSha256)
						throw new Error(
							"Legacy manifest digest does not match the pointer",
						);
					const { sourceCommit } = JSON.parse(new TextDecoder().decode(bytes));
					await replayArchiveLake(
						{ sourceCommit, manifestKey, manifestSha256, expectedBindings },
						replayReader,
					);
				}
			: undefined,
	);
	const receipts = new Map<string, ChunkReceipt[]>();
	const tableStats: TableStats[] = [];
	const tables = await exportArchiveLake(
		createHistoryBucket(source),
		lakeBucket,
		{
			previous,
			receipts,
			stats: tableStats,
			log,
		},
	);
	phases.reconcileMs = Math.round(monotonicMs() - reconcileStarted);
	log(`Parquet reconciliation finished elapsedMs=${phases.reconcileMs}`);
	const workCompletions = postgresUrl
		? await resend(() => exportPostgresWorkCompletions(postgresUrl, lakeBucket))
		: null;
	const manifest = {
		sourceCommit,
		startedAt,
		completedAt: new Date().toISOString(),
		exports,
		tables,
		workCompletions,
		timings: { phases, tables: tableStats },
	};
	const manifestKey = `${LAKE}/_runs/${manifest.completedAt.slice(0, 10)}/${randomUUID()}.json`;
	const bytes = utf8.encode(JSON.stringify(manifest));
	const manifestSha256 = sha256(bytes);
	await bucket.put(manifestKey, bytes);
	if (sha256(await bucket.get(manifestKey)) !== manifestSha256)
		throw new Error(
			`Lake run manifest read-back digest mismatch: ${manifestKey}`,
		);
	log(`Run manifest ${manifestKey} published`);
	if (replayReader && expectedBindings && sourceCommit) {
		log("Starting read-only replay");
		const replay = await replayArchiveLake(
			{ sourceCommit, manifestKey, manifestSha256, expectedBindings },
			replayReader,
		);
		await publishSourceIndex(bucket, replay, receipts);
		log(`Replay-verified source index published for ${manifestKey}`);
		console.log(JSON.stringify(replay));
		return;
	}
	console.log(
		JSON.stringify({
			mode: "partial",
			sourceCommit,
			startedAt,
			manifestKey,
			manifestSha256,
			completedAt: manifest.completedAt,
			exports,
			tables: tables.map(({ table, sourceObjects }) => ({
				table,
				sourceObjects,
			})),
			workCompletions,
		}),
	);
}

if (import.meta.main) await main();
