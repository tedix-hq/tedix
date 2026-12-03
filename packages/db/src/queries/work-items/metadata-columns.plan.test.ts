import { expect, it } from "vite-plus/test";
import { createMigratedSqlite } from "../../test/migrated-sqlite";

it("projects Work metadata and recomputes observer report and wake state", () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`INSERT INTO work_items(id,org_id,project_id,title,created_at,admission_spec_revision,metadata) VALUES
			('work','org','project','Example','2026-11-18','test','{"repositoryObserver":1,"executor":"codex","source":"example","observerWokenAt":"2026-11-18"}')`);
	expect(
		sqlite
			.prepare(
				"SELECT repository_observer,report,observer_woken_at,metadata_executor,metadata_source FROM work_items",
			)
			.get(),
	).toEqual({
		repository_observer: 1,
		report: null,
		observer_woken_at: "2026-11-18",
		metadata_executor: "codex",
		metadata_source: "example",
	});
	sqlite.exec(
		`UPDATE work_items SET metadata=json_set(metadata,'$.report',json('{"done":true}'),'$.observerWokenAt','2026-11-19')`,
	);
	expect(
		sqlite.prepare("SELECT report,observer_woken_at FROM work_items").get(),
	).toEqual({ report: '{"done":true}', observer_woken_at: "2026-11-19" });
	expect(
		sqlite.prepare("SELECT id FROM work_items WHERE report IS NULL").all(),
	).toEqual([]);
});
