import { it, expect, onTestFinished, vi } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { isUniqueConstraintError } from "../../utils/unique-constraint";
import type { DbClient } from "../../client";
import { createSkillEntry } from "./skill-crud";
import { listRankableSkillEntries } from "./skill-lookups";

async function createSkillFixture() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('org', 'Example', 'example'), ('other', 'Other', 'other');
		INSERT INTO tedis (id, organization_id, name, slug)
		VALUES ('tedi', 'org', 'First', 'first'), ('other', 'org', 'Second', 'second');
	`);
	return fixture;
}

it("revalidates tenant, readability, and lifecycle for rankable IDs on Postgres", async () => {
	const { engine, db } = await createSkillFixture();
	const insert =
		"INSERT INTO skill_entries (id, organization_id, tedi_id, title, content, visibility, lifecycle_state) VALUES ($1, $2, $3, $4, $5, $6, $7)";
	for (const row of [
		["a", "org", null, "A", "", "org", "active"],
		["b", "org", "tedi", "B", "", "private", "proven"],
		["c", "other", null, "C", "", "org", "active"],
		["d", "org", "other", "D", "", "private", "active"],
		["e", "org", null, "E", "", "org", "draft"],
	])
		await engine.query(insert, row);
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
});

it("rejects a conflicting explicit slug but suffixes a conflicting title-derived slug on Postgres", async () => {
	const { db } = await createSkillFixture();
	const skill = {
		organizationId: "org",
		title: "My Skill",
		content: "",
		mcpAppBindings: null,
	};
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
