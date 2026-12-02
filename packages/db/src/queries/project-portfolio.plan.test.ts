import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { listProjectPortfolio } from "./projects";

it("seeks each project's next item, health and latest report from an index", async () => {
	const sqlite = createMigratedSqlite();
	const statements: string[] = [];
	const db = createDbQueryClient(
		createD1Facade(sqlite, {
			onPrepare: (statement) => {
				statements.push(statement);
			},
		}),
	);
	await listProjectPortfolio(db, { orgId: "org-example", limit: 1000 });
	const plan = (needle: string) => {
		const query = statements.find((s) => s.includes(needle))!;
		const params = Array.from(
			{ length: (query.match(/\?/g) ?? []).length },
			() => "org-example",
		);
		return sqlite
			.prepare(`EXPLAIN QUERY PLAN ${query}`)
			.all(...params)
			.map((row) => String(row.detail))
			.join(" | ");
	};
	const areas = plan("next_item");
	expect(areas).toContain(
		"idx_work_items_org_project_disposition (org_id=? AND project_id=? AND disposition=?)",
	);
	expect(areas).toContain(
		"idx_work_project_health_observed (org_id=? AND project_id=?)",
	);
	expect(areas).toContain("idx_work_agent_sessions_org_project_last_event");
	expect(areas).not.toMatch(/SCAN (next|judged|report)\b/);
});
