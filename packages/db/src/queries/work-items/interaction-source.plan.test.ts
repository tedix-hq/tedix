import { expect, it } from "vite-plus/test";
import { createMigratedSqlite } from "../../test/migrated-sqlite";

it("recomputes a stored interaction source when its metadata changes", () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// This checks the generated source column, so lift the
	// lifecycle guards that make interaction metadata immutable.
	for (const { name } of sqlite
		.prepare(
			"SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='work_interactions'",
		)
		.all())
		sqlite.exec(`DROP TRIGGER "${String(name)}"`);
	sqlite.exec(`INSERT INTO work_interactions
		(id, org_id, work_item_id, kind, subject, prompt, creator_type, creator_id, created_at, metadata)
		VALUES ('one', 'org', 'work', 'question', 'Status', '?', 'system', 'tedix', '2026-11-18', '{"source":"commitment_followup"}'),
		('missing', 'org', 'work', 'question', 'Status', '?', 'system', 'tedix', '2026-11-18', '{}')`);
	const query =
		"SELECT id FROM work_interactions WHERE org_id=? AND source=? AND status=? ORDER BY created_at";
	expect(
		sqlite.prepare(query).all("org", "commitment_followup", "open"),
	).toEqual([{ id: "one" }]);
	sqlite.exec(
		`UPDATE work_interactions SET metadata='{"source":"support-draft"}' WHERE id='one'`,
	);
	expect(
		sqlite.prepare(query).all("org", "commitment_followup", "open"),
	).toEqual([]);
	expect(sqlite.prepare(query).all("org", "support-draft", "open")).toEqual([
		{ id: "one" },
	]);
	expect(
		sqlite
			.prepare("SELECT source FROM work_interactions WHERE id='missing'")
			.get()?.source,
	).toBeNull();
});
