import { expect, it } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { auditLowQualitySkills } from "./skill-quality";

it("bounds the skill audit scan and returns an empty page past the scan window", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	try {
		await engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example');
			WITH RECURSIVE skills(id) AS (
				SELECT 1 UNION ALL SELECT id + 1 FROM skills WHERE id < 10001
			)
			INSERT INTO skill_entries (
				id, organization_id, title, content, description, lifecycle_state,
				success_count, updated_at
			)
			SELECT id, 'org', 'Daily report', '# Report',
				CASE WHEN id = 1 THEN NULL
					ELSE 'Summarizes the available data for the daily report.' END,
				'active', 2, CASE WHEN id = 1 THEN '2026-01-01' ELSE '2025-12-31' END
			FROM skills
		`);

		await expect(
			auditLowQualitySkills(db, "org", { offset: 1e9 }),
		).resolves.toMatchObject({
			scanned: 10_000,
			candidates: [],
			total: 1,
		});
		await expect(
			auditLowQualitySkills(db, "org", { offset: Number.NaN }),
		).resolves.toMatchObject({
			offset: 0,
			scanned: 1000,
			candidates: [{ entry: { id: "1" } }],
		});
	} finally {
		await close();
	}
});
