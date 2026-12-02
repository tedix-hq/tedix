import { getTableName } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { LOGS_DB_TABLES } from "../schema/logs-db";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { schemaDdl } from "../test/schema-ddl";
import {
	createHistoryReader,
	HISTORY_TABLES,
	type HistoryRow,
} from "./history-export";

it("can page raw history against the actual main and logs schemas", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Add the tables only the logs database has.
	const inMain = sqlite.prepare(
		"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
	);
	sqlite.exec(
		schemaDdl(
			...LOGS_DB_TABLES.filter((table) => !inMain.get(getTableName(table))),
		),
	);
	const reader = createHistoryReader(
		async (query, params) =>
			sqlite.prepare(query).all(...params) as HistoryRow[],
	);
	expect(await reader.owners("skill_runs", "org_example")).toEqual([]);
	expect(await reader.owners("tedis", "org_example")).toEqual([]);
	for (const table of HISTORY_TABLES) {
		const highWater = await reader.highWater(table);
		expect(
			await reader.page(table, {
				organization: "org_example",
				from: "2026-01-01T00:00:00Z",
				to: "2026-02-01T00:00:00Z",
				after: 0,
				highWater,
				owners: [],
			}),
		).toEqual([]);
	}
});
