import { sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPGlite } from "../test/pglite-facade";
import { readUnusedTableCountsReport } from "./unused-table-counts-report";

describe("unused table counts report", () => {
	it("counts a table that exists and reports a missing one without failing", async () => {
		const pg = await createMigratedPGlite();
		onTestFinished(pg.close);
		const db = pg.db;
		await db.run(sql`DROP TABLE IF EXISTS tedi_plugin_events CASCADE`);
		await db.run(sql`INSERT INTO platform_cron_checkpoints (schedule_id, through)
			VALUES ('work-dispatch-shadow', '2026-12-01'),
				('work-dispatch-shadow:replay', '2026-12-01'),
				('work-item-lease-expiry', '2026-12-01')`);

		const report = await readUnusedTableCountsReport(db, {
			deadline: Date.now() + 20_000,
		});
		expect(report.complete).toBe(true);
		const row = (table: string) =>
			report.rows.find((candidate) => candidate.table === table);
		expect(row("tedi_plugin_events")).toMatchObject({
			exists: false,
			rows: null,
		});
		expect(row("platform_cron_checkpoints")).toMatchObject({
			exists: true,
			rows: 2,
		});
		expect(row("platform_cron_executions")).toMatchObject({
			exists: true,
			rows: 0,
		});
		expect(
			report.rows.every((candidate) =>
				candidate.exists ? candidate.rows !== null : candidate.rows === null,
			),
		).toBe(true);
	});
});
