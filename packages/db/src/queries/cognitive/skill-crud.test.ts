import { DatabaseSync } from "node:sqlite";
import { it, expect, vi } from "vite-plus/test";
import { createDbClient } from "../../client";
import { createD1Facade } from "../../test/d1-facade";
import { isUniqueConstraintError } from "../../utils/unique-constraint";
import type { DbClient } from "../../client";
import { createSkillEntry } from "./skill-crud";
import { listRankableSkillEntries } from "./skill-lookups";

function createSkillFixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`CREATE TABLE skill_entries (
				id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, tedi_id TEXT,
				domain_id TEXT, title TEXT NOT NULL, slug TEXT, folder_path TEXT, description TEXT,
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
			CREATE UNIQUE INDEX uniq_skill_entries_org_slug
				ON skill_entries (organization_id, slug);
			`);
	return { sqlite, db: createDbClient(createD1Facade(sqlite)) };
}

it("revalidates tenant, readability, and lifecycle for rankable IDs on D1", async () => {
	const { sqlite, db } = createSkillFixture();
	const insert = sqlite.prepare(
		"INSERT INTO skill_entries(id,organization_id,tedi_id,title,content,visibility,lifecycle_state) VALUES(?,?,?,?,?,?,?)",
	);
	for (const row of [
		["a", "org", null, "A", "", "org", "active"],
		["b", "org", "tedi", "B", "", "private", "proven"],
		["c", "other", null, "C", "", "org", "active"],
		["d", "org", "other", "D", "", "private", "active"],
		["e", "org", null, "E", "", "org", "draft"],
	])
		insert.run(...row);
	expect(
		(
			await listRankableSkillEntries(db, "org", "tedi", [
				"a",
				"b",
				"c",
				"d",
				"e",
			])
		)
			.map((row) => row.id)
			.sort(),
	).toEqual(["a", "b"]);
	await expect(
		listRankableSkillEntries(db, "org", "tedi", Array(41).fill("a")),
	).rejects.toThrow();
	sqlite.close();
});

it("rejects a conflicting explicit slug but suffixes a conflicting title-derived slug on D1", async () => {
	const { sqlite, db } = createSkillFixture();
	const skill = {
		organizationId: "org",
		title: "My Skill",
		content: "",
		mcpAppBindings: null,
	};
	try {
		await createSkillEntry(db, {
			...skill,
			id: crypto.randomUUID(),
			slug: "my-skill",
		});
		await expect(
			createSkillEntry(db, {
				...skill,
				id: crypto.randomUUID(),
				slug: "my-skill",
			}),
		).rejects.toSatisfy(isUniqueConstraintError);
		const created = await createSkillEntry(db, {
			...skill,
			id: "12345678-aaaa-bbbb-cccc-1234567890ab",
		});
		expect(created.slug).toBe("my-skill-12345678");
	} finally {
		sqlite.close();
	}
});

it("retries createSkillEntry once with a suffixed slug when the driver reports Postgres 23505 under a Drizzle wrapper", async () => {
	const driver = Object.assign(
		new Error('duplicate key value violates unique constraint "skill_slug"'),
		{ code: "23505" },
	);
	const wrapped = new Error("Failed query: insert into skill_entries ...", {
		cause: driver,
	});
	wrapped.name = "DrizzleQueryError";
	const id = "12345678-aaaa-bbbb-cccc-1234567890ab";
	const row = { id, slug: "my-skill-12345678" };
	const returning = vi
		.fn()
		.mockRejectedValueOnce(wrapped)
		.mockResolvedValueOnce([row]);
	const values = vi.fn(() => ({ returning }));
	const db = {
		query: { skillEntries: { findFirst: vi.fn(async () => undefined) } },
		insert: vi.fn(() => ({ values })),
	} as unknown as DbClient;

	const created = await createSkillEntry(db, {
		id,
		organizationId: "org",
		title: "My Skill",
		content: "",
		mcpAppBindings: null,
	});

	expect(created).toBe(row);
	expect(values).toHaveBeenCalledTimes(2);
	expect(values).toHaveBeenNthCalledWith(
		1,
		expect.objectContaining({ slug: "my-skill" }),
	);
	expect(values).toHaveBeenNthCalledWith(
		2,
		expect.objectContaining({ slug: "my-skill-12345678" }),
	);
});
