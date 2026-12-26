import { readSkillToolRefs } from "@tedix/api-contract/utils/skill-frontmatter";
import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	listAllSkillsForOrg,
	listExecutableSkillWorkflowsForOrg,
} from "./skill-inventory";

describe("skill inventory search", () => {
	let fixture: Awaited<ReturnType<typeof createMigratedPostgres>>;

	beforeEach(async () => {
		fixture = await createMigratedPostgres();
		onTestFinished(fixture.close);
		await fixture.engine.exec(`
			INSERT INTO organizations (id, name, slug)
			VALUES ('org-1', 'Example', 'example'), ('org-2', 'Other', 'other');
			INSERT INTO tedis (id, organization_id, name, slug)
			VALUES ('tedi-1', 'org-1', 'First', 'first');
			INSERT INTO memory_domains (id, organization_id, name)
			VALUES ('domain-ops', 'org-1', 'Operations');
			INSERT INTO skill_entries (
				id, organization_id, title, slug, folder_path, description, content, files,
				visibility, lifecycle_state, updated_at
			) VALUES
				('skill-1', 'org-1', 'Weekly digest', 'weekly-digest', 'operations/reports',
				 'Sends the customer report', '# Digest',
				 '{"scripts/workflow.ts":"export default {}"}', 'org', 'active',
				 '2026-08-30T10:00:00.000Z'),
				('skill-2', 'org-1', 'Invoice review', 'invoice-review', NULL,
				 'Checks accounting totals', '# Review', NULL, 'org', 'active',
				 '2026-08-30T09:00:00.000Z'),
				('skill-3', 'org-2', 'Other digest', 'other-digest', 'operations',
				 'Must remain tenant isolated', '# Other',
				 '{"scripts/workflow.ts":"export default {}"}', 'org', 'active',
					'2026-08-30T11:00:00.000Z');
			UPDATE skill_entries
			SET domain_id = 'domain-ops', tedi_id = 'tedi-1'
			WHERE id = 'skill-1';
			INSERT INTO skill_entries (
				id, organization_id, tedi_id, domain_id, title, slug, folder_path,
				description, content, visibility, lifecycle_state, supersedes_id, updated_at
			) VALUES
				('skill-4', 'org-1', NULL, 'domain-ops', 'Baseline', 'baseline',
				 'operations/overrides', 'Org baseline', '# Baseline', 'org', 'active', NULL,
				 '2026-08-30T08:00:00.000Z'),
				('skill-5', 'org-1', 'tedi-1', 'domain-ops', 'Override', 'override',
				 'operations/overrides', 'Tedi override', '# Override', 'private', 'active',
				 'skill-4', '2026-08-30T12:00:00.000Z');
		`);
	});

	it("projects summary rows without loading bodies, file JSON, or archived content", async () => {
		const frontmatter =
			"---\r\nname: weekly-digest\r\ntools: [mail.search_messages, work]\r\n---";
		const body = "private-procedure-body".repeat(10_000);
		await expect(
			fixture.engine.query(
				"UPDATE skill_entries SET files = $1 WHERE id = 'skill-1'",
				["invalid JSON"],
			),
		).rejects.toMatchObject({ code: "22P02" });
		const files = { "scripts/workflow.ts": body };
		await fixture.engine.query(
			"UPDATE skill_entries SET content = $1, files = $2, agent_skills_format = $3, archived_from = $4 WHERE id = 'skill-1'",
			[`${frontmatter}\r\n${body}`, files, body, { content: body }],
		);
		const page = await listAllSkillsForOrg(fixture.db, "org-1", {
			summary: true,
			visibility: "org",
			query: "weekly",
			limit: 1,
		});
		expect(page.total).toBe(1);
		expect(page.entries.map((row) => row.id)).toEqual(["skill-1"]);
		const row = page.entries[0]!;
		expect(row.content).not.toContain("private-procedure-body");
		expect(row.content).toContain("[summary view");
		expect(readSkillToolRefs(row.content)).toEqual([
			"mail.search_messages",
			"work",
		]);
		expect(row.files).toBeNull();
		expect(row.agentSkillsFormat).toBeNull();
		expect(row.archivedFrom).toBeNull();
		expect(
			(await listAllSkillsForOrg(fixture.db, "org-1", { query: "weekly" }))
				.entries[0],
		).toMatchObject({
			files,
			agentSkillsFormat: body,
			archivedFrom: { content: body },
		});
	});

	it("finds a named skill by its words, ahead of newer matches on a short page", async () => {
		await fixture.engine.exec(`
			UPDATE skill_entries SET description = 'Follows the digest weekly'
			WHERE id = 'skill-2';
			UPDATE skill_entries SET updated_at = '2026-08-30T13:00:00.000Z'
			WHERE id = 'skill-2';
		`);
		const page = await listAllSkillsForOrg(fixture.db, "org-1", {
			query: "Digest weekly",
			limit: 1,
		});
		expect(page.total).toBe(2);
		expect(page.entries.map((entry) => entry.id)).toEqual(["skill-1"]);
	});

	it("searches only executable workflow skills within the tenant", async () => {
		const result = await listExecutableSkillWorkflowsForOrg(
			fixture.db,
			"org-1",
			{
				query: "digest",
			},
		);

		expect(result.total).toBe(1);
		expect(result.entries.map((entry) => entry.id)).toEqual(["skill-1"]);
	});

	it("excludes improvement copies from executable workflows before counts", async () => {
		await fixture.engine.exec(`UPDATE skill_entries
			SET files = '{"scripts/workflow.ts":"export default {}"}',
				source_skill_id = 'skill-1', tags = '["workflow-improvement"]'
			WHERE id = 'skill-5';
			UPDATE skill_entries
			SET files = '{"scripts/workflow.ts":"export default {}"}',
				tags = '["workflow-improvement"]'
			WHERE id = 'skill-2';`);

		const all = await listExecutableSkillWorkflowsForOrg(fixture.db, "org-1");
		expect(all.entries.map((entry) => entry.id).sort()).toEqual([
			"skill-1",
			"skill-2",
			"skill-5",
		]);

		const filtered = await listExecutableSkillWorkflowsForOrg(
			fixture.db,
			"org-1",
			{
				excludeImprovements: true,
			},
		);
		// skill-5 is an improvement copy (source + tag); skill-2 carries the
		// tag alone without a source skill, so it is not a copy.
		expect(filtered.total).toBe(2);
		expect(filtered.entries.map((entry) => entry.id).sort()).toEqual([
			"skill-1",
			"skill-2",
		]);
	});
});
