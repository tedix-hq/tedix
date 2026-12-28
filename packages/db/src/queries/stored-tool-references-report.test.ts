import { sql } from "drizzle-orm";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { readStoredToolReferences } from "./stored-tool-references-report";

it("reads every definition table and finds tools by mounted name and by row id", async () => {
	const pg = await createMigratedPostgres();
	onTestFinished(pg.close);
	const db = pg.db;
	const toolRow = "11111111-1111-4111-8111-111111111111";
	await db.run(sql`SET session_replication_role = replica`);
	await db.run(sql`INSERT INTO apps (id, organization_id, name, slug, created_at, updated_at)
		VALUES ('22222222-2222-4222-8222-222222222222', '55555555-5555-4555-8555-555555555555', 'Tedix', 'tedix', '2026-12-01', '2026-12-01')`);
	await db.run(sql`INSERT INTO app_tools (id, app_id, tool_type_id, tool_id, title, input_schema, config, created_at, updated_at)
		VALUES (${toolRow}, '22222222-2222-4222-8222-222222222222', '66666666-6666-4666-8666-666666666666', 'get_quarter_report', 'Report', '{}', '{}', '2026-12-01', '2026-12-01')`);
	await db.run(sql`INSERT INTO skill_workflow_sources (skill_id, sha256, workflow_source)
		VALUES ('33333333-3333-4333-8333-333333333333', 'a', 'await tools.call("tedix__list_old_things"); await tools.call("home__ask"); secret_customer_tool()')`);
	await db.run(sql`INSERT INTO skill_workflow_sources (skill_id, sha256, workflow_source)
		VALUES ('77777777-7777-4777-8777-777777777777', 'b', 'This function calls ask_later(), a different tool.'),
		       ('77777777-7777-4777-8777-777777777777', 'c', 'await home.ask({}); await home.ask({});')`);
	await db.run(sql`INSERT INTO tedis (id, organization_id, name, slug, runtime_profile_id, personality)
		VALUES ('99999999-9999-4999-8999-999999999999', '55555555-5555-4555-8555-555555555555', 'Sample tedi', 'sample', '88888888-8888-4888-8888-888888888888', 'Use home.read_delegated_tedi_traces to review delegated runs.')`);
	await db.run(
		sql`INSERT INTO os_approval_rules (id, organization_id, action_kind, subject, tool_slug, verb, decision, created_by_kind, created_by_id, created_at)
		VALUES ('44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555', 'tool', 'tool', ${toolRow}, 'use', 'allow', 'user', 'u', '2026-12-01')`,
	);

	const report = await readStoredToolReferences(db, {
		names: ["list_old_things", "ask", "read_delegated_tedi_traces"],
		deadline: Date.now() + 60_000,
	});
	expect(report.rows.filter((row) => row.error)).toEqual([]);
	expect(report.complete).toBe(true);
	const tools = (table: string) =>
		report.rows.find((row) => row.table === table)?.tools;
	expect(tools("skill_workflow_sources")).toEqual([
		"ask 2",
		"list_old_things 1",
	]);
	expect(tools("os_approval_rules")).toEqual(["get_quarter_report 1"]);
	expect(tools("tedis")).toEqual(["read_delegated_tedi_traces 1"]);
});
