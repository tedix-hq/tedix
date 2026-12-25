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
import { retentionPartitionMonth } from "@tedix/db/schema-pg/retention-partitions";
import {
	LOG_ARCHIVE_FORMAT,
	type LogArchivePartition,
} from "@tedix/db/utils/log-archive";
import { encodeParquet } from "@tedix/db/utils/parquet-encode";
import { decodeParquet } from "@tedix/db/utils/parquet";
import { expandAuditMetadata } from "../src/queries/audit/metadata";

type Row = Record<string, string | number | null>;
const tables = ["audit_events", "external_agent_attributions"] as const;
const digest = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");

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
				let owner = "";
				let month = "";
				let count = 0;
				function flush() {
					if (!rows.length) return;
					const id = `d1-${encodedSource}-${count}`;
					const prefix = `pg-archive/v1/${table}/${pathComponent(owner)}/${month}/${encodeURIComponent(id)}`;
					const objectKey = `${prefix}.parquet`;
					const bytes = encodeParquet(columns, rows);
					const stored = object(objectKey, bytes);
					const checksum = digest(stored);
					assert.equal(
						checksum,
						digest(bytes),
						`Parquet checksum mismatch: ${objectKey}`,
					);
					assert.deepEqual(
						decodeParquet(stored).rows,
						rows,
						`Source row mismatch: ${objectKey}`,
					);
					const verifiedAt =
						mode === "build" ? new Date().toISOString() : undefined;
					const identity = {
						table,
						ownerId: owner,
						month,
						objectKey,
						format: LOG_ARCHIVE_FORMAT,
						rowCount: rows.length,
					};
					const manifest = (at: string): LogArchivePartition => ({
						...retentionPartitionMonth(month),
						...identity,
						id,
						createdAt: at,
						receipt: {
							...identity,
							id: `${id}:${checksum}`,
							partitionId: id,
							checksum: `sha256:${checksum}`,
							verifiedAt: at,
						},
					});
					const saved: LogArchivePartition = JSON.parse(
						object(
							`${prefix}.receipt.json`,
							verifiedAt ? JSON.stringify(manifest(verifiedAt)) : "",
						).toString(),
					);
					assert(Number.isFinite(Date.parse(saved.createdAt)));
					assert.deepEqual(
						saved,
						manifest(verifiedAt ?? saved.createdAt),
						`Manifest mismatch: ${objectKey}`,
					);
					count += rows.length;
					rows = [];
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
					if (
						owner !== row.organization_id ||
						month !== nextMonth ||
						rows.length >= 500
					)
						flush();
					owner = row.organization_id;
					month = nextMonth;
					rows.push(row);
				}
				flush();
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
	return { totals, objects: keys.size };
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
