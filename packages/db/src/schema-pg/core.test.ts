import { readFileSync } from "node:fs";
import { getColumns, getTableName, is, type Column } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import { expect, it } from "vite-plus/test";
import * as core from "./core";

// Retired on D1 only for historical SQLite foreign keys; Postgres keeps it migration-owned.
const D1_ONLY = new Set(["tedi_tasks"]);

async function sharedD1Tables(): Promise<Map<string, SQLiteTable>> {
	const config = readFileSync(
		new URL("../../drizzle.config.ts", import.meta.url),
		"utf8",
	);
	const inputs = [...config.matchAll(/"\.\/(src\/schema\/[^"]+\.ts)"/g)].map(
		(match) => match[1]!,
	);
	expect(inputs.length).toBeGreaterThan(1);
	const tables = new Map<string, SQLiteTable>();
	for (const input of inputs) {
		const module = await import(
			new URL(`../../${input}`, import.meta.url).href
		);
		for (const value of Object.values(module))
			if (is(value, SQLiteTable) && !D1_ONLY.has(getTableName(value)))
				tables.set(getTableName(value), value);
	}
	return tables;
}

// coreTable() hands a query the Postgres table typed as its D1 table, so a
// column missing or renamed on one side reads or writes the wrong column.
it("keeps every shared D1 table's name and columns in the authored Postgres schema", async () => {
	const pgTables = new Map<string, PgTable>();
	for (const value of Object.values(core) as unknown[])
		if (is(value, PgTable)) pgTables.set(getTableName(value), value);
	const mismatches: string[] = [];
	for (const [name, d1] of await sharedD1Tables()) {
		const pg = pgTables.get(name);
		if (!pg) {
			mismatches.push(`${name}: missing on Postgres`);
			continue;
		}
		const pgColumns: Record<string, Column> = getColumns(pg);
		const d1Columns: Record<string, Column> = getColumns(d1);
		for (const [key, column] of Object.entries(d1Columns))
			if (pgColumns[key]?.name !== column.name)
				mismatches.push(
					`${name}.${key}: ${column.name} on D1, ${pgColumns[key]?.name ?? "absent"} on Postgres`,
				);
		for (const key of Object.keys(pgColumns))
			if (!(key in d1Columns) && key !== "sequence")
				mismatches.push(`${name}.${key}: Postgres only`);
	}
	expect(mismatches).toEqual([]);
});
