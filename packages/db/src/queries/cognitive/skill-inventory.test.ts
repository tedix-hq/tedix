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
	listSkillPromotionCandidates,
} from "./skill-inventory";

describe("skill inventory search", () => {
	let fixture: Awaited<ReturnType<typeof createMigratedPostgres>>;
	const statements: string[] = [];

	beforeEach(async () => {
		fixture = await createMigratedPostgres((sql) => void statements.push(sql));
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

	it("reads each populated page and its exact total in one statement", async () => {
		// Every sort key ties, so only the id orders these rows.
		await fixture.engine.exec(`
			INSERT INTO skill_entries (
				id, organization_id, tedi_id, title, slug, content, files, visibility,
				lifecycle_state, success_count, updated_at
			) SELECT 'tie-' || n, 'org-1', 'tedi-1', 'Tied skill', 'tied-' || n, '# Tied',
				'{"scripts/workflow.ts":"export default {}"}', 'org', 'active', 7,
				'2026-08-31T10:00:00.000Z'
			FROM generate_series(1, 5) AS n;
		`);
		const { db } = fixture;
		type Page = { limit: number; offset: number };
		const lists = {
			full: (page: Page, query = "tied") =>
				listAllSkillsForOrg(db, "org-1", { ...page, query }),
			summary: (page: Page, query = "tied") =>
				listAllSkillsForOrg(db, "org-1", {
					...page,
					query,
					summary: true,
					catalogView: "reusable",
					tediId: "tedi-1",
				}),
			workflows: (page: Page, query = "tied") =>
				listExecutableSkillWorkflowsForOrg(db, "org-1", { ...page, query }),
			// Promotion has no text search; an unused app matches nothing.
			promotion: (page: Page, query?: string) =>
				listSkillPromotionCandidates(db, "org-1", {
					...page,
					minSuccessCount: 7,
					appId: query,
				}),
		};
		for (const [name, list] of Object.entries(lists)) {
			const read = async (page: Page, query?: string) => {
				statements.length = 0;
				const { entries, total } = await list(page, query);
				return {
					ids: entries.map((entry) => entry.id),
					keys: Object.keys(entries[0] ?? {}),
					total,
					statements: statements.length,
				};
			};
			const first = await read({ limit: 2, offset: 0 });
			expect(first, name).toMatchObject({
				ids: ["tie-5", "tie-4"],
				total: 5,
				statements: 1,
			});
			expect(first.keys, name).toContain("title");
			expect(
				first.keys.filter((key) => /total|page|entry/i.test(key)),
				name,
			).toEqual([]);
			expect(await read({ limit: 2, offset: 2 }), name).toMatchObject({
				ids: ["tie-3", "tie-2"],
				total: 5,
				statements: 1,
			});
			expect(await read({ limit: 2, offset: 50 }), name).toMatchObject({
				ids: [],
				total: 5,
				statements: 2,
			});
			expect(await read({ limit: 2, offset: 0 }, "absent"), name).toMatchObject(
				{ ids: [], total: 0, statements: 1 },
			);
		}
	});
});
