import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { asc } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { createDbQueryClient } from "../query-client";
import { mcpTasks, type NewMcpTask } from "../schema/mcp-tasks";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import { pruneExpiredMcpTasks } from "./mcp-tasks";

async function fixture(store: "d1" | "postgres") {
	if (store === "d1") {
		const sqlite = createMigratedSqlite();
		return {
			db: createDbQueryClient(createD1Facade(sqlite)),
			close: () => sqlite.close(),
		};
	}
	const fixture = await createPGliteFacade();
	for (const migration of readMigrationFiles({
		migrationsFolder: fileURLToPath(
			new URL("../../drizzle-pg", import.meta.url),
		),
	}))
		for (const ddl of migration.sql) await fixture.engine.exec(ddl);
	return fixture;
}

describe.each(["d1", "postgres"] as const)(
	"expired MCP task cleanup: %s",
	(store) => {
		it("deletes only finished rows past the grace period, in bounded batches", async () => {
			const { db, close } = await fixture(store);
			const table = coreTable(db, mcpTasks);
			const now = new Date("2026-12-15T12:00:00.000Z");
			const old = "2026-12-13T12:00:00.000Z";
			const recent = "2026-12-15T11:00:00.000Z";
			const row = (
				id: string,
				status: NewMcpTask["status"],
				expiresAt: string | null,
			): NewMcpTask => ({
				id,
				taskId: `generic-${id}`,
				orgId: "example",
				appId: "app",
				toolName: "tool",
				status,
				expiresAt,
			});
			await db
				.insert(table)
				.values([
					row("done-1", "completed", old),
					row("done-2", "failed", old),
					row("done-3", "cancelled", old),
					row("open", "working", old),
					row("waiting", "input_required", old),
					row("recent", "completed", recent),
					row("no-expiry", "completed", null),
				]);

			expect(
				await pruneExpiredMcpTasks(db, now, { batchSize: 2, maxBatches: 1 }),
			).toEqual({ deletedRows: 2, batches: 1, stoppedBy: "limit" });
			expect(await pruneExpiredMcpTasks(db, now, { batchSize: 2 })).toEqual({
				deletedRows: 1,
				batches: 1,
				stoppedBy: "drained",
			});
			expect(
				await db.select({ id: table.id }).from(table).orderBy(asc(table.id)),
			).toEqual([
				{ id: "no-expiry" },
				{ id: "open" },
				{ id: "recent" },
				{ id: "waiting" },
			]);
			await close();
		});
	},
);
