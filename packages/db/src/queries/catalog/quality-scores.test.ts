import { eq } from "drizzle-orm";
import { expect, it, onTestFinished } from "vite-plus/test";
import { appCatalog } from "../../schema-pg/tables/access";
import { appCatalogMcpTools } from "../../schema-pg/tables/app-catalog";
import { createMigratedPostgres } from "../../test/test-postgres";
import { calculateAndUpdateScores } from "./quality-scores";

const NOW = "2026-10-20T12:00:00.000Z";

it("scores scanned MCP apps from their active tools", async () => {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	await db.insert(appCatalog).values({
		id: "app",
		name: "App",
		slug: "app",
		connectorType: "MCP",
		mcpToolCount: 1,
		lastSyncedAt: NOW,
	});
	await db.insert(appCatalogMcpTools).values({
		id: "tool",
		catalogAppId: "app",
		toolName: "get_record",
		detectedAt: NOW,
		lastSeenAt: NOW,
	});

	expect(await calculateAndUpdateScores(db)).toBe(1);
	const [row] = await db
		.select({ scores: appCatalog.scores })
		.from(appCatalog)
		.where(eq(appCatalog.id, "app"));
	expect(row?.scores).toMatchObject({
		missingOutputSchemaTools: ["get_record"],
		lastCalculatedAt: expect.any(String),
	});
});
