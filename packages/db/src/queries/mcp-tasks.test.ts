import { asc } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { mcpTasks, type NewMcpTask } from "../schema/mcp-tasks";
import { createMigratedPostgres } from "../test/test-postgres";
import { pruneExpiredMcpTasks } from "./mcp-tasks";

async function fixture() {
	const fixture = await createMigratedPostgres();
	return fixture;
}

describe("expired MCP task cleanup", () => {
	it("deletes only finished rows past the grace period, in bounded batches", async () => {
		const { db, close } = await fixture();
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
});
