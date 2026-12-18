import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { createDbClient } from "../../client";
import { skillEntries } from "../../schema/cognitive";
import { readMarks } from "../../schema/read-marks";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { auditLowQualitySkills } from "./skill-quality";

it("bounds the skill audit scan and returns an empty page past the scan window", async () => {
	const sqlite = new DatabaseSync(":memory:", {
		enableForeignKeyConstraints: false,
	});
	try {
		sqlite.exec(schemaDdl(skillEntries, readMarks));
		sqlite.exec(`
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
				'active', 2, CASE WHEN id = 1 THEN '2026-01-01' END
			FROM skills
		`);
		const db = createDbClient(createD1Facade(sqlite));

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
		sqlite.close();
	}
});
