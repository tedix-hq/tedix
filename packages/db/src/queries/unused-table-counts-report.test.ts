import { sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPGlite } from "../test/pglite-facade";
import { readUnusedTableCountsReport } from "./unused-table-counts-report";

describe("unused column counts report", () => {
	it("counts totals and filled columns, and reports a missing table without failing", async () => {
		const pg = await createMigratedPGlite();
		onTestFinished(pg.close);
		const db = pg.db;
		await db.run(sql`DROP TABLE IF EXISTS tedi_cron_executions CASCADE`);
		await db.run(sql`INSERT INTO billing_service_rate_cards (
				id, service_key, operation_key, version, status, provider,
				provider_endpoint, credit_cost, customer_value_micros,
				provider_cost_ceiling_micros, effective_at, metadata, created_at
			) VALUES
				('card-1', 'seo', 'research_keywords', 1, 'active', 'dataforseo',
					'/v3/live', 4, 10000, 30000, '2026-12-01', '{}', '2026-12-01'),
				('card-2', 'seo', 'research_keywords', 2, 'draft', 'dataforseo',
					'', 4, 10000, 30000, '2026-12-01', '{}', '2026-12-01')`);

		const report = await readUnusedTableCountsReport(db, {
			deadline: Date.now() + 20_000,
		});
		expect(report.complete).toBe(true);
		const row = (table: string, filter: string | null) =>
			report.rows.find(
				(candidate) => candidate.table === table && candidate.filter === filter,
			);
		expect(row("tedi_cron_executions", null)).toMatchObject({
			exists: false,
			rows: null,
		});
		expect(row("billing_service_rate_cards", null)?.rows).toBe(2);
		expect(
			row("billing_service_rate_cards", "provider_endpoint <> ''")?.rows,
		).toBe(1);
		// Every condition must be valid SQL against the migrated schema.
		expect(
			report.rows.every((candidate) =>
				candidate.exists ? candidate.rows !== null : candidate.rows === null,
			),
		).toBe(true);
	});
});
