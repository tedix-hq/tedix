import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { readWorkLegacyShapesReport } from "./work-legacy-shapes-report";

describe("readWorkLegacyShapesReport", () => {
	it("counts every row across pages on Postgres", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		onTestFinished(close);
		// Table shapes only: no writer triggers or foreign keys.
		await engine.exec("SET session_replication_role = replica");
		await engine.exec(`
			INSERT INTO work_items
				(id, org_id, title, disposition, admission_spec_revision, reviewer_lease_expires_at, created_at, updated_at)
			SELECT 'item-' || lpad(i::text, 5, '0'),
				CASE WHEN i % 2 = 1 THEN 'org-example' ELSE 'org-other' END,
				'Example',
				CASE WHEN i % 3 <> 0 THEN 'completed' ELSE 'accepted' END,
				'test-spec',
				CASE WHEN i % 100 = 0 THEN '2026-12-02T00:00:00.000Z' END,
				'2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'
			FROM generate_series(0, 1202) AS i
		`);

		const report = await readWorkLegacyShapesReport(db, {
			deadline: Date.now() + 60_000,
		});

		// A check whose SQL Postgres refuses reports an error instead of a count.
		expect(report.rows.filter((row) => row.error)).toEqual([]);
		expect(report.complete).toBe(true);
		const count = (check: string) =>
			report.rows.find((row) => row.check === check)?.count;
		expect(count("work_items.reviewer_lease_expires_at set")).toBe(13);
		expect(count("work_items.work_class NULL (open)")).toBe(401);
	});
});
