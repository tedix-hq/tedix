/**
 * Build or verify a private, local R2 object tree from two sealed D1 SQLite
 * snapshots.
 *
 *   bun packages/db/scripts/sealed-log-archive.ts build|verify OUTPUT SNAPSHOT_1 SNAPSHOT_2
 *     [--tables a,b] [--run-owners runs.json]
 *
 * Both snapshots must hold every named table. `skill_run_artifacts` rows carry
 * only a run ID, so that table needs `--run-owners`: a JSON object from run ID
 * to organization ID. Rows of a run it does not name stay out of the archive
 * and are counted as `unowned`.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { Database } from "bun:sqlite";
import { getColumns, getTableName } from "drizzle-orm";
import { LOGS_DB_TABLES } from "@tedix/db/schema/logs-db";
import {
	LOG_ARCHIVE_KEY_BYTES,
	LOG_ARCHIVE_PLATFORM_OWNER,
	LOG_ARCHIVE_TABLES,
	type LogArchiveCatalog,
	type LogArchiveChunk,
	logArchiveCatalogKey,
	logArchiveChunkKey,
	logArchiveKeyBucket,
	logArchiveKeysKey,
	logArchiveKeyText,
} from "@tedix/db/utils/log-archive-catalog";
import { encodeParquet } from "@tedix/db/utils/parquet-encode";
import { decodeParquet } from "@tedix/db/utils/parquet";
import { expandAuditMetadata } from "../src/queries/audit/metadata";

type Row = Record<string, string | number | null>;
const DEFAULT_TABLES = ["audit_events", "external_agent_attributions"];
// One chunk is one download and decode for a page, so keep it a few megabytes.
const CHUNK_ROWS = 5000;
const CHUNK_CHARACTERS = 8 * 1024 * 1024;
const KEYS_PER_BUCKET = 4096;
const digest = (bytes: Uint8Array | string) =>
	createHash("sha256").update(bytes).digest("hex");
const checksum = (bytes: Uint8Array) => `sha256:${digest(bytes)}`;

function expandMetadata(db: Database, row: Row) {
	if (typeof row.metadata !== "string") return;
	const metadata = JSON.parse(row.metadata);
	if (!metadata) return;
	if (metadata._r !== undefined) {
		assert(
			metadata._r &&
				typeof metadata._r === "object" &&
				!Array.isArray(metadata._r),
		);
		for (const [key, ref] of Object.entries(metadata._r)) {
			assert(
				(key === "a" || key === "c") && typeof ref === "string",
				"Unknown audit metadata reference",
			);
			const kind = key === "a" ? "app" : "client";
			const field = `${kind}Id`;
			const match = db
				.query<{ value: string }, [string, string, string]>(
					"SELECT value FROM audit_metadata_refs WHERE organization_id=? AND ref=? AND kind=?",
				)
				.get(String(row.organization_id), ref, kind);
			assert(
				match &&
					(metadata[field] === undefined || metadata[field] === match.value),
				"Missing or conflicting audit metadata reference",
			);
			metadata[field] = match.value;
		}
		delete metadata._r;
	}
	row.metadata = JSON.stringify(
		expandAuditMetadata({ actorId: String(row.actor_id), metadata }).metadata,
	);
}

/** One tenant-month of one source: its chunks and the catalog that finds them. */
class MonthArchive {
	private readonly chunks: LogArchiveChunk[] = [];
	private readonly tuples = new Map<string, number>();
	/** `hash prefix + chunk position` in hex, so text order is hash order. */
	private readonly keys = new Set<string>();

	constructor(
		private readonly identity: Pick<
			LogArchiveCatalog,
			"table" | "ownerId" | "month" | "source"
		>,
		private readonly index: {
			facets: readonly string[];
			keys: readonly string[];
		},
	) {}

	nextChunkKey() {
		return logArchiveChunkKey(this.identity, this.chunks.length);
	}

	add(rows: readonly Row[], times: readonly string[], bytes: Uint8Array) {
		const position = this.chunks.length;
		assert(position < 2 ** 16, "Too many chunks in one month");
		const counts = new Map<number, number>();
		for (const row of rows) {
			const text = JSON.stringify(
				this.index.facets.map((column) => row[column] ?? null),
			);
			const tuple = this.tuples.get(text) ?? this.tuples.size;
			this.tuples.set(text, tuple);
			counts.set(tuple, (counts.get(tuple) ?? 0) + 1);
			for (const column of this.index.keys) {
				const value = row[column];
				if (value === null) continue;
				assert(typeof value === "string", `Invalid archive key: ${column}`);
				this.keys.add(
					digest(logArchiveKeyText(column, value)).slice(0, 12) +
						position.toString(16).padStart(4, "0"),
				);
			}
		}
		this.chunks.push({
			rowCount: rows.length,
			checksum: checksum(bytes),
			min: times[0]!,
			max: times.at(-1)!,
			counts: [...counts].flat(),
		});
	}

	/** The key object and the catalog that describes it and every chunk. */
	finish(verifiedAt: string) {
		const bucketCount = Math.ceil(this.keys.size / KEYS_PER_BUCKET);
		const buckets = Array.from({ length: bucketCount }, (): string[] => []);
		for (const key of [...this.keys].sort())
			buckets[logArchiveKeyBucket(key, bucketCount)]!.push(key);
		const contents = buckets.map((keys) => Buffer.from(keys.join(""), "hex"));
		const keys = Buffer.concat(contents);
		assert.equal(keys.length, this.keys.size * LOG_ARCHIVE_KEY_BYTES);
		const catalog: LogArchiveCatalog = {
			version: 1,
			...this.identity,
			verifiedAt,
			facets: {
				columns: [...this.index.facets],
				tuples: [...this.tuples.keys()].map((text) => JSON.parse(text)),
			},
			keys: {
				columns: [...this.index.keys],
				buckets: contents.map((bytes) => ({
					bytes: bytes.length,
					checksum: checksum(bytes),
				})),
			},
			chunks: this.chunks,
		};
		return {
			keysKey: logArchiveKeysKey(this.identity),
			keys,
			catalogKey: logArchiveCatalogKey(this.identity),
			catalog,
		};
	}
}

function pathComponent(value: unknown): string {
	assert(
		typeof value === "string" && value && value !== "." && value !== "..",
		"Invalid archive path component",
	);
	return encodeURIComponent(value);
}

function sealedLogArchive(
	mode: "build" | "verify",
	output: string,
	snapshots: string[],
	tables: readonly string[],
	runOwners: Readonly<Record<string, string>>,
) {
	assert.equal(snapshots.length, 2, "Expected both sealed SQLite snapshots");
	const keys = new Set<string>();
	const sources = new Set<string>();
	const totals: {
		source: string;
		table: string;
		rows: number;
		unowned?: number;
	}[] = [];
	// Readers download the catalogs of every month they cover, so report their size.
	const catalogs = { count: 0, bytes: 0, largest: 0 };
	function object(key: string, contents: Uint8Array | string) {
		assert(!keys.has(key), `Duplicate object ${key}`);
		keys.add(key);
		const file = join(output, key);
		if (mode === "build") {
			mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
			writeFileSync(file, contents, { flag: "wx", mode: 0o600 });
		}
		return readFileSync(file);
	}
	for (const snapshot of snapshots) {
		const db = new Database(snapshot, { readonly: true });
		try {
			db.exec("BEGIN");
			const directory = db
				.query<{ id: string; state: string; to_ts: string }, []>(
					"SELECT id,state,to_ts FROM log_partition LIMIT 2",
				)
				.all();
			assert.equal(directory.length, 1, "Expected one partition directory row");
			const source = directory[0]!;
			assert.equal(source.state, "sealed");
			assert(
				Number.isFinite(Date.parse(source.to_ts)),
				"Missing sealed upper bound",
			);
			const encodedSource = pathComponent(source.id);
			assert(
				!sources.has(source.id),
				"Snapshots must have distinct partition IDs",
			);
			sources.add(source.id);
			for (const table of tables) {
				const archived = LOG_ARCHIVE_TABLES[table];
				const schema = LOGS_DB_TABLES.find(
					(candidate) => getTableName(candidate) === table,
				);
				assert(archived && schema, `Unknown archive table: ${table}`);
				const { owner: ownerColumn, time } = archived;
				const columns = Object.values(getColumns(schema)).map((column) => ({
					name: column.name,
					type:
						column.getSQLType() === "text"
							? ("string" as const)
							: ("double" as const),
				}));
				assert.deepEqual(
					db
						.query<{ name: string }, []>(`PRAGMA table_xinfo(${table})`)
						.all()
						.map((c) => c.name)
						.sort(),
					columns.map((c) => c.name).sort(),
					`Unexpected source schema: ${table}`,
				);
				const projection = columns.map((c) => c.name).join(",");
				if (!ownerColumn) {
					db.exec(
						"CREATE TEMP TABLE run_owners (run_id TEXT PRIMARY KEY, archive_owner TEXT NOT NULL)",
					);
					const insert = db.query("INSERT INTO run_owners VALUES (?, ?)");
					for (const entry of Object.entries(runOwners)) insert.run(...entry);
				}
				const statement = db.query<Row & { archive_owner: string }, []>(
					ownerColumn
						? `SELECT ${projection}, coalesce(${ownerColumn}, '${LOG_ARCHIVE_PLATFORM_OWNER}') AS archive_owner FROM ${table} ORDER BY archive_owner, ${time}, id`
						: `SELECT ${projection}, archive_owner FROM ${table} JOIN run_owners USING (run_id) ORDER BY archive_owner, ${time}, id`,
				);
				let rows: Row[] = [];
				let times: string[] = [];
				let characters = 0;
				let owner = "";
				let month = "";
				let count = 0;
				let archive: MonthArchive | undefined;
				function flush() {
					if (!archive || !rows.length) return;
					const objectKey = archive.nextChunkKey();
					const bytes = encodeParquet(columns, rows);
					const stored = object(objectKey, bytes);
					assert.equal(
						checksum(stored),
						checksum(bytes),
						`Parquet checksum mismatch: ${objectKey}`,
					);
					assert.deepEqual(
						decodeParquet(stored).rows,
						rows,
						`Source row mismatch: ${objectKey}`,
					);
					archive.add(rows, times, stored);
					count += rows.length;
					rows = [];
					times = [];
					characters = 0;
				}
				function finishMonth() {
					flush();
					if (!archive) return;
					const built = archive.finish(new Date().toISOString());
					assert.equal(
						checksum(object(built.keysKey, built.keys)),
						checksum(built.keys),
						`Key index mismatch: ${built.keysKey}`,
					);
					const text = object(
						built.catalogKey,
						JSON.stringify(built.catalog),
					).toString();
					const saved: LogArchiveCatalog = JSON.parse(text);
					assert(Number.isFinite(Date.parse(saved.verifiedAt)));
					assert.deepEqual(
						saved,
						{ ...built.catalog, verifiedAt: saved.verifiedAt },
						`Catalog mismatch: ${built.catalogKey}`,
					);
					catalogs.count += 1;
					catalogs.bytes += text.length;
					catalogs.largest = Math.max(catalogs.largest, text.length);
					archive = undefined;
				}
				for (const { archive_owner, ...row } of statement.iterate()) {
					assert(archive_owner && typeof row.id === "string" && row.id);
					const value = row[time];
					let date: string;
					if (table === "audit_events") {
						assert(
							typeof value === "number" && Number.isFinite(value),
							"Expected epoch seconds",
						);
						date = new Date(value * 1000).toISOString();
					} else {
						assert(
							typeof value === "string" && Number.isFinite(Date.parse(value)),
							`Expected a text time: ${table}.${time}`,
						);
						date = value;
					}
					if (table === "audit_events") expandMetadata(db, row);
					else if (typeof row.metadata === "string") JSON.parse(row.metadata);
					const nextMonth = date.slice(0, 7);
					if (owner !== archive_owner || month !== nextMonth) {
						finishMonth();
						owner = archive_owner;
						month = nextMonth;
						pathComponent(owner);
						archive = new MonthArchive(
							{ table, ownerId: owner, month, source: encodedSource },
							archived,
						);
					} else if (
						rows.length >= CHUNK_ROWS ||
						characters >= CHUNK_CHARACTERS
					)
						flush();
					rows.push(row);
					times.push(date);
					for (const value of Object.values(row))
						characters += typeof value === "string" ? value.length : 8;
				}
				finishMonth();
				const stored = db
					.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`)
					.get()!.n;
				if (ownerColumn) assert.equal(count, stored);
				totals.push({
					source: source.id,
					table,
					rows: count,
					...(ownerColumn ? {} : { unowned: stored - count }),
				});
			}
			assert.equal(
				object(`log-deletion-sources/v1/${encodedSource}`, "").length,
				0,
			);
		} finally {
			db.close();
		}
	}
	for (const file of readdirSync(output, {
		recursive: true,
		withFileTypes: true,
	})) {
		if (!file.isDirectory())
			assert(
				file.isFile() &&
					keys.has(relative(output, join(file.parentPath, file.name))),
				"Unexpected archive object",
			);
	}
	return { totals, objects: keys.size, catalogs };
}

if (import.meta.main) {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			tables: { type: "string", default: DEFAULT_TABLES.join(",") },
			"run-owners": { type: "string" },
		},
	});
	const [mode, output, ...snapshots] = positionals;
	assert(
		(mode === "build" || mode === "verify") && output,
		"Usage: bun packages/db/scripts/sealed-log-archive.ts build|verify OUTPUT SNAPSHOT_1 SNAPSHOT_2 [--tables a,b] [--run-owners runs.json]",
	);
	const tables = values.tables.split(",");
	const ownersFile = values["run-owners"];
	assert(
		ownersFile || tables.every((table) => LOG_ARCHIVE_TABLES[table]?.owner),
		"These tables need --run-owners",
	);
	const runOwners = ownersFile
		? JSON.parse(readFileSync(ownersFile, "utf8"))
		: {};
	if (mode === "verify")
		console.log(
			JSON.stringify(
				sealedLogArchive(mode, output, snapshots, tables, runOwners),
			),
		);
	else {
		assert(!existsSync(output), "Build requires a new output directory");
		const staging = mkdtempSync(`${output}.partial-`);
		try {
			const report = sealedLogArchive(
				mode,
				staging,
				snapshots,
				tables,
				runOwners,
			);
			renameSync(staging, output);
			console.log(JSON.stringify(report));
		} finally {
			if (existsSync(staging)) rmSync(staging, { recursive: true });
		}
	}
}
