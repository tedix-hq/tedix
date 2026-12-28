/**
 * Hand-written test DDL must not invent tables or columns.
 *
 * A fixture can declare a subset of columns, but a query that uses a column
 * invented by the fixture can pass here and fail on real D1.
 *
 * Prefer `schemaDdl()` from ./schema-ddl.ts for new fixtures.
 */

import { readdirSync, readFileSync } from "node:fs";
import { getColumns, getTableName, is } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import { expect, it } from "vite-plus/test";

const QUERIES_DIR = new URL("../queries/", import.meta.url);
const SCHEMA_DIR = new URL("../schema/", import.meta.url);

/**
 * Tables one test file may create although the schema lacks them. Each entry
 * holds for that file only; the same table in another file still fails.
 */
const TABLES_OUTSIDE_SCHEMA: Record<string, readonly string[]> = {
	"legacy-cleanup-preflight-reports.test.ts": [
		// Dropped by a deferred migration; the report counts them in production until then.
		"memory_fact_citation_backfills",
		"jobs",
		// Scratch table for the duplicate index report.
		"twins",
	],
};

async function realColumnsByTable(): Promise<Map<string, Set<string>>> {
	const tables = new Map<string, Set<string>>();
	const inputs = readdirSync(SCHEMA_DIR).filter(
		(name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
	);
	for (const input of inputs) {
		const module = await import(new URL(input, SCHEMA_DIR).href);
		for (const value of Object.values(module)) {
			if (!is(value, SQLiteTable)) continue;
			const columns = Object.values(getColumns(value));
			tables.set(
				getTableName(value),
				new Set(columns.map((column) => column.name)),
			);
		}
	}
	return tables;
}

interface DeclaredTable {
	table: string;
	columns: string[];
}

/** Every `CREATE TABLE` a test file declares, with the columns it names. */
function parseDeclaredTables(text: string): DeclaredTable[] {
	const declared: DeclaredTable[] = [];
	const header = /CREATE TABLE (?:IF NOT EXISTS )?"?([a-z_0-9]+)"?\s*\(/gi;

	for (const match of text.matchAll(header)) {
		const open = (match.index ?? 0) + match[0].length;
		// Walk to the matching close paren so nested types and CHECK clauses
		// cannot end the block early.
		let depth = 1;
		let i = open;
		for (; i < text.length && depth > 0; i += 1) {
			if (text[i] === "(") depth += 1;
			else if (text[i] === ")") depth -= 1;
		}
		const body = text.slice(open, i - 1);

		// Split the body on top-level commas — one definition per part — so a
		// CHECK clause or a multi-column constraint cannot break the column list.
		const parts: string[] = [];
		let parenDepth = 0;
		let current = "";
		for (const char of body) {
			if (char === "(") parenDepth += 1;
			else if (char === ")") parenDepth -= 1;
			if (char === "," && parenDepth === 0) {
				parts.push(current);
				current = "";
				continue;
			}
			current += char;
		}
		parts.push(current);

		const columns = parts
			.map(
				(part) =>
					part
						.trim()
						.match(
							/^"?([a-z_0-9]+)"?\s+(?:TEXT|INTEGER|REAL|BLOB|NUMERIC)\b/i,
						)?.[1],
			)
			.filter((name): name is string => Boolean(name));

		if (columns.length > 0) {
			declared.push({ table: match[1] ?? "", columns });
		}
	}
	return declared;
}

it("declares no table or column the schema does not have", async () => {
	const real = await realColumnsByTable();
	const mismatches: string[] = [];

	for (const file of readdirSync(QUERIES_DIR).filter((f) =>
		f.endsWith(".test.ts"),
	)) {
		const text = readFileSync(new URL(file, QUERIES_DIR), "utf8");
		for (const { table, columns } of parseDeclaredTables(text)) {
			// This Postgres migration ledger is owned by apps/core-copy.
			if (table === "core_copy_migrations") continue;
			if (TABLES_OUTSIDE_SCHEMA[file]?.includes(table)) continue;
			const actual = real.get(table);
			if (!actual) {
				mismatches.push(`${file}: unknown table ${table}`);
				continue;
			}
			for (const column of columns) {
				if (!actual.has(column)) {
					mismatches.push(`${file}: unknown column ${table}.${column}`);
				}
			}
		}
	}

	expect(mismatches).toEqual([]);
});
