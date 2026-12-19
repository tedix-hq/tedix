import { readSkillToolRefs } from "@tedix/api-contract/utils/skill-frontmatter";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../../client";
import { createD1Facade } from "../../test/d1-facade";
import {
	listAllSkillsForOrg,
	listExecutableSkillWorkflowsForOrg,
} from "./skill-inventory";

describe("skill inventory search", () => {
	let sqlite: DatabaseSync;
	let db: ReturnType<typeof createDbClient>;

	beforeEach(() => {
		sqlite = new DatabaseSync(":memory:");
		sqlite.exec(`
			CREATE TABLE skill_entries (
				id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, tedi_id TEXT,
				domain_id TEXT, title TEXT NOT NULL, slug TEXT, folder_path TEXT,
				description TEXT,
				content TEXT NOT NULL, files TEXT, input_schema TEXT,
				success_count INTEGER NOT NULL DEFAULT 0,
				failure_count INTEGER NOT NULL DEFAULT 0, last_used_at TEXT,
				avg_duration_ms INTEGER, revision INTEGER NOT NULL DEFAULT 1,
				revision_reasoning TEXT, supersedes_id TEXT, source_skill_id TEXT,
				source_revision INTEGER, improvement_adoption TEXT, visibility TEXT NOT NULL DEFAULT 'private',
				agent_skills_format TEXT, r2_path TEXT, app_id TEXT, tool_ids TEXT, mcp_app_bindings TEXT,
				summary TEXT, tags TEXT, audience TEXT, preconditions TEXT,
				lifecycle_state TEXT DEFAULT 'draft', archived_from TEXT, review_flagged_at TEXT,
				review_flag_reason TEXT, pace_layer TEXT NOT NULL DEFAULT 'innovation',
				proposed_by_tedi_id TEXT, created_at TEXT, updated_at TEXT
			);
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
		db = createDbClient(createD1Facade(sqlite));
	});

	it("projects summary rows without loading bodies, file JSON, or archived content", async () => {
		const frontmatter =
			"---\r\nname: weekly-digest\r\ntools: [mail.search_messages, work]\r\n---";
		const body = "private-procedure-body".repeat(10_000);
		sqlite
			.prepare(
				"UPDATE skill_entries SET content = ?, files = ?, agent_skills_format = ?, archived_from = ? WHERE id = 'skill-1'",
			)
			.run(
				`${frontmatter}\r\n${body}`,
				"invalid JSON must not be decoded",
				body,
				JSON.stringify({ content: body }),
			);
		const page = await listAllSkillsForOrg(db, "org-1", {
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
		await expect(
			listAllSkillsForOrg(db, "org-1", { query: "weekly" }),
		).rejects.toThrow();
	});

	it("searches only executable workflow skills within the tenant", async () => {
		const result = await listExecutableSkillWorkflowsForOrg(db, "org-1", {
			query: "digest",
		});

		expect(result.total).toBe(1);
		expect(result.entries.map((entry) => entry.id)).toEqual(["skill-1"]);
	});

	it("excludes improvement copies from executable workflows before counts", async () => {
		sqlite.exec(`UPDATE skill_entries
			SET files = '{"scripts/workflow.ts":"export default {}"}',
				source_skill_id = 'skill-1', tags = '["workflow-improvement"]'
			WHERE id = 'skill-5';
			UPDATE skill_entries
			SET files = '{"scripts/workflow.ts":"export default {}"}',
				tags = '["workflow-improvement"]'
			WHERE id = 'skill-2';`);

		const all = await listExecutableSkillWorkflowsForOrg(db, "org-1");
		expect(all.entries.map((entry) => entry.id).sort()).toEqual([
			"skill-1",
			"skill-2",
			"skill-5",
		]);

		const filtered = await listExecutableSkillWorkflowsForOrg(db, "org-1", {
			excludeImprovements: true,
		});
		// skill-5 is an improvement copy (source + tag); skill-2 carries the
		// tag alone without a source skill, so it is not a copy.
		expect(filtered.total).toBe(2);
		expect(filtered.entries.map((entry) => entry.id).sort()).toEqual([
			"skill-1",
			"skill-2",
		]);
	});
});
