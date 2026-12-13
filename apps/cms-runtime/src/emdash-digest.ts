import { createHash } from "node:crypto";
import { CMS_RECOVERY_DIGEST_ALGORITHM } from "./cms-recovery-workflow";

function canonicalSqlValue(value: unknown): [string, string | number | null] {
	if (value === null) return ["null", null];
	if (typeof value === "string") return ["text", value];
	if (typeof value === "number" && Number.isFinite(value))
		return ["number", value];
	if (value instanceof ArrayBuffer)
		return [
			"blob",
			Array.from(new Uint8Array(value), (byte) =>
				byte.toString(16).padStart(2, "0"),
			).join(""),
		];
	if (ArrayBuffer.isView(value))
		return [
			"blob",
			Array.from(
				new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
				(byte) => byte.toString(16).padStart(2, "0"),
			).join(""),
		];
	throw new Error(
		"CMS site restore drill encountered unsupported SQLite value",
	);
}

function quoteSqlIdentifier(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

/** Synchronous DO SQLite reads form one event-loop snapshot. Include every
 * stored table and schema object except the drill's own mutation sentinel. */
export function digestCmsSiteSqlite(sql: DurableObjectStorage["sql"]): string {
	const schema = sql
		.exec<{
			type: string;
			name: string;
			tbl_name: string;
			sql: string | null;
		}>(
			"SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name <> '_tedix_cms_restore_drill' AND tbl_name <> '_tedix_cms_restore_drill' ORDER BY type, name",
		)
		.toArray();
	const hash = createHash("sha256");
	hash.update(JSON.stringify(["cms-site-sqlite-v1", schema]));
	for (const table of schema.filter((item) => item.type === "table")) {
		const rows = sql
			.exec<Record<string, string | number | null | ArrayBuffer>>(
				`SELECT * FROM ${quoteSqlIdentifier(table.name)}`,
			)
			.toArray()
			.map((row) =>
				JSON.stringify(
					Object.keys(row)
						.sort()
						.map((column) => [column, canonicalSqlValue(row[column])]),
				),
			)
			.sort();
		hash.update(JSON.stringify([table.name, rows]));
	}
	return hash.digest("hex");
}

/** The customer capture includes every SQLite schema object and row. Bound the
 * synchronous work so a large database fails closed before the DO's 30s
 * blockConcurrencyWhile deadline or memory limit. */
export function digestCmsRecoverySqlite(
	sql: DurableObjectStorage["sql"],
): string {
	const MAX_DATABASE_BYTES = 64 * 1024 * 1024;
	const MAX_DIGEST_BYTES = 16 * 1024 * 1024;
	const MAX_SCHEMA_OBJECTS = 512;
	const MAX_ROWS = 20_000;
	const MAX_DIGEST_MS = 20_000;
	if (
		!Number.isFinite(sql.databaseSize) ||
		sql.databaseSize > MAX_DATABASE_BYTES
	)
		throw new Error("CMS recovery database exceeds digest size limit");
	const started = Date.now();
	let bytes = 0;
	let rowsSeen = 0;
	const charge = (value: string) => {
		bytes += new TextEncoder().encode(value).byteLength;
		if (bytes > MAX_DIGEST_BYTES || Date.now() - started > MAX_DIGEST_MS)
			throw new Error("CMS recovery database exceeds digest work limit");
	};
	const schema: Array<{
		type: string;
		name: string;
		tbl_name: string;
		sql: string | null;
	}> = [];
	for (const item of sql.exec<{
		type: string;
		name: string;
		tbl_name: string;
		sql: string | null;
	}>(
		"SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name",
	)) {
		if (schema.length >= MAX_SCHEMA_OBJECTS)
			throw new Error("CMS recovery database exceeds schema digest limit");
		charge(JSON.stringify(item));
		schema.push(item);
	}
	const hash = createHash("sha256");
	const schemaValue = JSON.stringify([CMS_RECOVERY_DIGEST_ALGORITHM, schema]);
	charge(schemaValue);
	hash.update(schemaValue);
	for (const table of schema.filter((item) => item.type === "table")) {
		const rows: string[] = [];
		for (const row of sql.exec<
			Record<string, string | number | null | ArrayBuffer>
		>(`SELECT * FROM ${quoteSqlIdentifier(table.name)}`)) {
			if (++rowsSeen > MAX_ROWS)
				throw new Error("CMS recovery database exceeds row digest limit");
			for (const value of Object.values(row)) {
				const blobBytes =
					value instanceof ArrayBuffer
						? value.byteLength
						: ArrayBuffer.isView(value)
							? value.byteLength
							: 0;
				// Hex encoding doubles a blob before JSON and sorting allocate more.
				if (blobBytes * 2 > MAX_DIGEST_BYTES - bytes)
					throw new Error("CMS recovery database exceeds digest work limit");
			}
			const encoded = JSON.stringify(
				Object.keys(row)
					.sort()
					.map((column) => [column, canonicalSqlValue(row[column])]),
			);
			charge(encoded);
			rows.push(encoded);
		}
		rows.sort();
		const tableValue = JSON.stringify([table.name, rows]);
		charge(tableValue);
		hash.update(tableValue);
	}
	if (Date.now() - started > MAX_DIGEST_MS)
		throw new Error("CMS recovery database exceeds digest time limit");
	return hash.digest("hex");
}
