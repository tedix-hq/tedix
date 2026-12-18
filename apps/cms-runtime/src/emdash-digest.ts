import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { CMS_RECOVERY_DIGEST_ALGORITHM } from "./cms-recovery-workflow";

function canonicalSqlValue(value: unknown): [string, string | number | null] {
	if (value === null) return ["null", null];
	if (typeof value === "string") return ["text", value];
	if (typeof value === "number" && Number.isFinite(value))
		return ["number", value];
	if (value instanceof ArrayBuffer)
		return ["blob", Buffer.from(value).toString("hex")];
	if (ArrayBuffer.isView(value))
		return [
			"blob",
			Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString(
				"hex",
			),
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
	return digestCmsSqlite(sql, "drill");
}

/** The customer capture includes every SQLite schema object and row. */
export function digestCmsRecoverySqlite(
	sql: DurableObjectStorage["sql"],
): string {
	return digestCmsSqlite(sql, "recovery");
}

/** Bound the synchronous snapshot by database size, encoded bytes, row and
 * schema counts, and elapsed time. */
function digestCmsSqlite(
	sql: DurableObjectStorage["sql"],
	mode: "drill" | "recovery",
): string {
	const MAX_DATABASE_BYTES = 64 * 1024 * 1024;
	const MAX_DIGEST_BYTES = 16 * 1024 * 1024;
	const MAX_SCHEMA_OBJECTS = 512;
	const MAX_ROWS = 20_000;
	const MAX_DIGEST_MS = 20_000;
	const isDrill = mode === "drill";
	const database = isDrill
		? "CMS site restore drill database"
		: "CMS recovery database";
	const limitError = (reason: string) =>
		new Error(`${database} exceeds digest limit: ${reason}`);
	if (
		!Number.isFinite(sql.databaseSize) ||
		sql.databaseSize > MAX_DATABASE_BYTES
	)
		throw limitError("database size");
	const started = Date.now();
	const encoder = new TextEncoder();
	let bytes = 0;
	let rowsSeen = 0;
	const charge = (value: string) => {
		bytes += encoder.encode(value).byteLength;
		if (bytes > MAX_DIGEST_BYTES) throw limitError("encoded size");
		if (Date.now() - started > MAX_DIGEST_MS) throw limitError("elapsed time");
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
		isDrill
			? "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name <> '_tedix_cms_restore_drill' AND tbl_name <> '_tedix_cms_restore_drill' ORDER BY type, name"
			: "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name",
	)) {
		if (schema.length >= MAX_SCHEMA_OBJECTS)
			throw limitError("schema object count");
		charge(JSON.stringify(item));
		schema.push(item);
	}
	const hash = createHash("sha256");
	const algorithm = isDrill
		? "cms-site-sqlite-v1"
		: CMS_RECOVERY_DIGEST_ALGORITHM;
	const schemaValue = JSON.stringify([algorithm, schema]);
	charge(schemaValue);
	hash.update(schemaValue);
	for (const table of schema.filter((item) => item.type === "table")) {
		const rows: string[] = [];
		for (const row of sql.exec<
			Record<string, string | number | null | ArrayBuffer>
		>(`SELECT * FROM ${quoteSqlIdentifier(table.name)}`)) {
			if (++rowsSeen > MAX_ROWS) throw limitError("row count");
			let hexBytes = 0;
			for (const value of Object.values(row)) {
				// Hex encoding doubles a blob before JSON and sorting allocate more.
				if (value instanceof ArrayBuffer || ArrayBuffer.isView(value))
					hexBytes += value.byteLength * 2;
			}
			if (hexBytes > MAX_DIGEST_BYTES - bytes) throw limitError("encoded size");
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
	if (Date.now() - started > MAX_DIGEST_MS) throw limitError("elapsed time");
	return hash.digest("hex");
}
