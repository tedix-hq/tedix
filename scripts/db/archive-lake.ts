#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { S3Client } from "bun";
import {
	HISTORY_TABLES,
	type HistoryRow,
} from "@tedix/db/queries/history-export";
import {
	decodeParquet,
	encodeParquet,
	type ParquetColumnSpec,
} from "@tedix/db/utils/parquet";
import {
	archiveKeys,
	createHistoryBucket,
	decodeArchiveRows,
	type HistoryBucket,
	rowTime,
	sha256,
} from "./history-export";

const LAKE = "lake/v1";
const commonColumns: ParquetColumnSpec[] = [
	{ name: "id", type: "string" },
	{ name: "archive_owner", type: "string" },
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
	minRowid: number;
	maxRowid: number;
}

interface ChunkReceipt {
	sourceKey: string;
	sourceSha256: string;
	partitions: PartitionReceipt[];
}

type Source = Pick<HistoryBucket, "get" | "list">;
type Destination = Pick<HistoryBucket, "get" | "put"> & {
	receipt(key: string): Promise<ChunkReceipt | null>;
};

function rowId(row: HistoryRow): number {
	const id = row.__rowid;
	if (typeof id !== "number" || !Number.isSafeInteger(id))
		throw new Error("Missing or invalid archive rowid");
	return id;
}

async function convertChunk(
	source: Source,
	destination: Destination,
	tableName: TableName,
	sourceKey: string,
): Promise<ChunkReceipt> {
	const table = HISTORY_TABLES.find((entry) => entry.table === tableName)!;
	const [, , , encodedOwner, chunkDay] = sourceKey.split("/");
	const owner = decodeURIComponent(encodedOwner!);
	const input = await source.get(sourceKey);
	const sourceSha256 = sha256(input);
	if (!sourceKey.endsWith(`-${sourceSha256}.ndjson.gz`))
		throw new Error(`Archive digest mismatch: ${sourceKey}`);
	const rows = decodeArchiveRows(input);
	const first = rows[0];
	const last = rows.at(-1);
	if (
		!first ||
		!last ||
		!owner ||
		sourceKey !==
			`d1-archive/v1/${tableName}/${encodeURIComponent(owner)}/${chunkDay}/${encodeURIComponent(String(first.id))}-${encodeURIComponent(String(last.id))}-${sourceSha256}.ndjson.gz`
	)
		throw new Error(`Invalid archive chunk key or endpoint IDs: ${sourceKey}`);

	const days = new Map<string, HistoryRow[]>();
	const rowids = new Set<number>();
	for (const row of rows) {
		// The retention writer uses this archive owner for unattributed calls.
		const rowOwner =
			row[table.owner] ??
			(tableName === "tedi_call_costs" ? "_platform" : null);
		if (!table.indirect && rowOwner !== owner)
			throw new Error(`Archive tenant mismatch: ${sourceKey}`);
		const id = rowId(row);
		if (typeof row.id !== "string" || rowids.has(id))
			throw new Error(`Invalid archive row identity: ${sourceKey}`);
		rowids.add(id);
		const day = rowTime(table, row)!.slice(0, 10);
		const partition = days.get(day) ?? [];
		partition.push(row);
		days.set(day, partition);
	}

	const partitions: PartitionReceipt[] = [];
	const columns = [...commonColumns, ...tableColumns[tableName]];
	const sourceRef = sha256(utf8.encode(sourceKey));
	for (const [day, partition] of days) {
		const projected = partition.map((row) => {
			const values = Object.fromEntries(
				tableColumns[tableName].map(({ name, type }) => {
					const value = row[name] ?? null;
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
				archive_owner: owner,
				__rowid: rowId(row),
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
		const ids = projected.map((row) => row.__rowid);
		partitions.push({
			day,
			key,
			parquetSha256,
			archiveRows: partition.length,
			parquetRows: decoded.length,
			minRowid: Math.min(...ids),
			maxRowid: Math.max(...ids),
		});
	}
	return { sourceKey, sourceSha256, partitions };
}

export async function exportArchiveLake(
	source: Source,
	destination: Destination,
) {
	const totals = [];
	for (const table of tables) {
		const days = new Map<
			string,
			{ day: string; archiveRows: number; parquetRows: number }
		>();
		let sourceObjects = 0;
		for await (const key of archiveKeys(source, `d1-archive/v1/${table}/`)) {
			const receiptKey = `${LAKE}/_sources/${table}/${sha256(utf8.encode(key))}.json`;
			let receipt = await destination.receipt(receiptKey);
			if (!receipt) {
				receipt = await convertChunk(source, destination, table, key);
				await destination.put(receiptKey, utf8.encode(JSON.stringify(receipt)));
			}
			if (
				receipt.sourceKey !== key ||
				!key.endsWith(`-${receipt.sourceSha256}.ndjson.gz`) ||
				!receipt.partitions.length ||
				receipt.partitions.some((part) => part.archiveRows !== part.parquetRows)
			)
				throw new Error(`Invalid lake source receipt: ${receiptKey}`);
			sourceObjects++;
			for (const part of receipt.partitions) {
				const day = days.get(part.day) ?? {
					day: part.day,
					archiveRows: 0,
					parquetRows: 0,
				};
				day.archiveRows += part.archiveRows;
				day.parquetRows += part.parquetRows;
				days.set(part.day, day);
			}
		}
		totals.push({
			table,
			sourceObjects,
			days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
		});
	}
	return totals;
}

function required(name: string) {
	const value = process.env[name];
	if (!value) throw new Error(`Set ${name} from the authorized installation`);
	return value;
}

async function main() {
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
	const bucket = createHistoryBucket(destination);
	const tables = await exportArchiveLake(createHistoryBucket(source), {
		...bucket,
		receipt: async (key) => {
			const file = destination.file(key);
			return (await file.exists())
				? ((await file.json()) as ChunkReceipt)
				: null;
		},
	});
	const manifest = { completedAt: new Date().toISOString(), tables };
	const manifestKey = `${LAKE}/_runs/${manifest.completedAt.slice(0, 10)}/${randomUUID()}.json`;
	const bytes = utf8.encode(JSON.stringify(manifest));
	await bucket.put(manifestKey, bytes);
	if (sha256(await bucket.get(manifestKey)) !== sha256(bytes))
		throw new Error(
			`Lake run manifest read-back digest mismatch: ${manifestKey}`,
		);
	console.log(JSON.stringify({ manifestKey, ...manifest }));
}

if (import.meta.main) await main();
