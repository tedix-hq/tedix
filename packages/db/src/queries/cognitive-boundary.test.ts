import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { listSkillCoverageToolsForApp } from "./cognitive/skill-tool-metadata";

async function fixture() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-1', 'One', 'one'),
			('org-2', 'Two', 'two');
		INSERT INTO apps (id, organization_id, name, slug) VALUES
			('app-1', 'org-1', 'App One', 'app-one'),
			('app-2', 'org-2', 'App Two', 'app-two');
		INSERT INTO app_tools (
			id, app_id, tool_id, title, input_schema, output_schema,
			annotations, meta, enabled, tool_type_id
		) VALUES
			('tool-1', 'app-1', 'read_one', 'Read One', '{"type":"object"}',
			 '{"type":"object"}', '{"readOnlyHint":true}', '{"coverage":"include"}', true, 'rpc'),
			('tool-2', 'app-1', 'write_one', 'Write One', '{"type":"object"}',
			 NULL, NULL, NULL, false, 'rpc'),
			('tool-private', 'app-2', 'private_two', 'Private Two', '{"type":"object"}',
			 NULL, NULL, NULL, true, 'rpc');
	`);
	return fixture;
}

describe("cognitive query boundary", () => {
	it("loads only the requested app's skill-coverage tool projection on Postgres", async () => {
		const { db } = await fixture();

		const tools = await listSkillCoverageToolsForApp(db, "app-1");

		expect(tools).toHaveLength(2);
		expect(tools.map(({ id }) => id).sort()).toEqual(["tool-1", "tool-2"]);
		expect(tools).toContainEqual({
			id: "tool-1",
			toolId: "read_one",
			title: "Read One",
			outputSchema: { type: "object" },
			annotations: { readOnlyHint: true },
			meta: { coverage: "include" },
			enabled: true,
		});
		expect(tools.find(({ id }) => id === "tool-2")?.enabled).toBe(false);
	});
});
