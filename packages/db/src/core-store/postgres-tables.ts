import type { getTableName } from "drizzle-orm";
import { registerCoreStore } from "./dialect";

type CoreTable = Parameters<typeof getTableName>[0];
let pgTables: ReadonlyMap<string, CoreTable> | undefined;

export function registerPostgresClient(
	db: object,
	tables: ReadonlyMap<string, CoreTable>,
): void {
	pgTables = tables;
	registerCoreStore(db, "postgres");
}

export function postgresTable(name: string): CoreTable {
	const table = pgTables?.get(name);
	if (!table) throw new Error(`Missing Postgres table: ${name}`);
	return table;
}
