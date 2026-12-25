/** Build or verify a private, local R2 object tree from two sealed D1 SQLite snapshots. */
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
import { Database } from "bun:sqlite";
import { getColumns } from "drizzle-orm";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { externalAgentAttributions } from "@tedix/db/schema/external-agent-identity";
import {
	LOG_ARCHIVE_INDEXES,
	LOG_ARCHIVE_KEY_BYTES,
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
const tables = ["audit_events", "external_agent_attributions"] as const;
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
				assert(typeof value === "string", `Missing archive key: ${column}`);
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
) {
	assert.equal(snapshots.length, 2, "Expected both sealed SQLite snapshots");
	const keys = new Set<string>();
	const sources = new Set<string>();
	const totals: { source: string; table: string; rows: number }[] = [];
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
				const schema =
					table === "audit_events" ? auditEvents : externalAgentAttributions;
				const columns = Object.values(getColumns(schema)).map(({ name }) => ({
					name,
					type:
						name === "timestamp" ? ("double" as const) : ("string" as const),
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
				const time = table === "audit_events" ? "timestamp" : "occurred_at";
				const statement = db.query<Row, []>(
					`SELECT ${projection} FROM ${table} ORDER BY organization_id, ${time}, id`,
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
				for (const row of statement.iterate()) {
					assert(
						typeof row.organization_id === "string" &&
							row.organization_id &&
							typeof row.id === "string" &&
							row.id,
					);
					let date: string;
					if (table === "audit_events") {
						assert(
							typeof row.timestamp === "number" &&
								Number.isFinite(row.timestamp),
							"Expected epoch seconds",
						);
						date = new Date(row.timestamp * 1000).toISOString();
						expandMetadata(db, row);
					} else {
						assert(
							typeof row.occurred_at === "string" &&
								Number.isFinite(Date.parse(row.occurred_at)),
						);
						date = row.occurred_at;
						if (typeof row.metadata === "string") JSON.parse(row.metadata);
					}
					const nextMonth = date.slice(0, 7);
					if (owner !== row.organization_id || month !== nextMonth) {
						finishMonth();
						owner = row.organization_id;
						month = nextMonth;
						pathComponent(owner);
						archive = new MonthArchive(
							{ table, ownerId: owner, month, source: encodedSource },
							LOG_ARCHIVE_INDEXES[table],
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
				assert.equal(
					count,
					db
						.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`)
						.get()!.n,
				);
				totals.push({ source: source.id, table, rows: count });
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
	const [mode, output, ...snapshots] = process.argv.slice(2);
	assert(
		(mode === "build" || mode === "verify") && output,
		"Usage: bun packages/db/scripts/sealed-log-archive.ts build|verify OUTPUT SNAPSHOT_1 SNAPSHOT_2",
	);
	if (mode === "verify")
		console.log(JSON.stringify(sealedLogArchive(mode, output, snapshots)));
	else {
		assert(!existsSync(output), "Build requires a new output directory");
		const staging = mkdtempSync(`${output}.partial-`);
		try {
			const report = sealedLogArchive(mode, staging, snapshots);
			renameSync(staging, output);
			console.log(JSON.stringify(report));
		} finally {
			if (existsSync(staging)) rmSync(staging, { recursive: true });
		}
	}
}
