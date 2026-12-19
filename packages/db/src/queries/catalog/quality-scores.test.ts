import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../../client";
import { appCatalog } from "../../schema/catalog";
import { appCatalogMcpTools } from "../../schema/catalog-mcp";
import { createD1Facade } from "../../test/d1-facade";
import {
	duplicateOutputColumns,
	outputColumnNames,
} from "../../test/output-columns";
import { schemaDdl } from "../../test/schema-ddl";
import { calculateAndUpdateScores } from "./quality-scores";

const NOW = "2026-10-20T12:00:00.000Z";
const databases: DatabaseSync[] = [];

afterEach(() => {
	for (const sqlite of databases.splice(0)) sqlite.close();
});

function setup() {
	const sqlite = new DatabaseSync(":memory:");
	databases.push(sqlite);
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(schemaDdl(appCatalog, appCatalogMcpTools));
	const queries: string[] = [];
	const db = createDbClient(
		createD1Facade(sqlite, {
			onPrepare: (query) => {
				queries.push(query);
			},
		}),
	);
	const seedApp = (id: string) =>
		db.insert(appCatalog).values({
			id,
			name: id,
			slug: id,
			connectorType: "MCP",
			mcpToolCount: 1,
			lastSyncedAt: NOW,
		});
	const seedTool = (id: string) =>
		db.insert(appCatalogMcpTools).values({
			id,
			catalogAppId: "app",
			toolName: "get_record",
			detectedAt: NOW,
			lastSeenAt: NOW,
		});
	return { db, queries, seedApp, seedTool };
}

describe("calculateAndUpdateScores", () => {
	// D1-only: D1 batch results are object rows that collapse duplicate output names.
	it("uses unique output column names in both reads for D1 batch safety", async () => {
		const { db, seedApp, seedTool, queries } = setup();
		await seedApp("app");
		await seedTool("tool");
		queries.length = 0;
		await calculateAndUpdateScores(db);
		const selects = queries.filter((query) => query.startsWith("select "));
		expect(selects).toHaveLength(2);
		for (const query of selects) {
			expect(outputColumnNames(query).length).toBeGreaterThan(0);
			expect(duplicateOutputColumns(query)).toEqual([]);
		}
	});
});
