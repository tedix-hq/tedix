import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { readWorkLegacyShapesReport } from "./work-legacy-shapes-report";

describe("readWorkLegacyShapesReport", () => {
	it("counts across pages without scanning a whole Work table", async () => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		const insert = sqlite.prepare(`INSERT INTO work_items
			(id, org_id, title, disposition, admission_spec_revision, reviewer_lease_expires_at, created_at)
			VALUES (?, ?, 'Example', ?, 'test-spec', ?, '2026-12-01T00:00:00.000Z')`);
		for (let i = 0; i < 1203; i++)
			insert.run(
				`item-${String(i).padStart(5, "0")}`,
				i % 2 ? "org-example" : "org-other",
				i % 3 ? "completed" : "accepted",
				i % 100 === 0 ? "2026-12-02T00:00:00.000Z" : null,
			);
		const queries: string[] = [];
		const db = createDbQueryClient(
			createD1Facade(sqlite, { onPrepare: (query) => queries.push(query) }),
		);

		const report = await readWorkLegacyShapesReport(db, {
			deadline: Date.now() + 60_000,
		});

		expect(report.complete).toBe(true);
		const count = (check: string) =>
			report.rows.find((row) => row.check === check)?.count;
		expect(count("work_items.reviewer_lease_expires_at set")).toBe(13);
		expect(count("work_items.work_class NULL (open)")).toBe(401);
		const plans = [...new Set(queries)]
			.filter((query) =>
				/"(work_items|work_attempts|work_evidence)"/.test(query),
			)
			.map((query) =>
				sqlite
					.prepare(`EXPLAIN QUERY PLAN ${query}`)
					.all()
					.map((row) => String(row.detail))
					.join(" | "),
			);
		expect(plans.length).toBeGreaterThanOrEqual(3);
		for (const plan of plans)
			expect(plan).not.toMatch(/SCAN (work_items|work_attempts|work_evidence)/);
	});
});
