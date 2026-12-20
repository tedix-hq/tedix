import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { moveSkillToFolder } from "./skill-folders";

describe("skill catalog folders", () => {
	let fixture: Awaited<ReturnType<typeof createMigratedPostgres>>;

	beforeEach(async () => {
		fixture = await createMigratedPostgres();
		onTestFinished(fixture.close);
		await fixture.engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Example', 'example');
			INSERT INTO skill_entries (id, organization_id, title, slug, content)
			VALUES ('skill-1', 'org-1', 'Digest', 'digest', '# Digest');
		`);
	});

	it("moves within one tenant without changing runtime identity or revision", async () => {
		expect(
			await moveSkillToFolder(
				fixture.db,
				"org-1",
				"skill-1",
				"operations/reports",
			),
		).toBe(true);
		const {
			rows: [skill],
		} = await fixture.engine.query(
			"SELECT slug, folder_path, revision::int FROM skill_entries",
		);
		expect(skill).toEqual({
			slug: "digest",
			folder_path: "operations/reports",
			revision: 1,
		});
		expect(
			await moveSkillToFolder(fixture.db, "org-2", "skill-1", "foreign"),
		).toBe(false);
	});

	it("moves a skill back to the catalog root", async () => {
		await moveSkillToFolder(fixture.db, "org-1", "skill-1", "operations");
		expect(await moveSkillToFolder(fixture.db, "org-1", "skill-1", null)).toBe(
			true,
		);
		expect(
			(await fixture.engine.query("SELECT folder_path FROM skill_entries"))
				.rows,
		).toEqual([{ folder_path: null }]);
	});
});
