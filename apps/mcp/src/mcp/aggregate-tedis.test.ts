import { validateSpec } from "@json-render/core";
import { isMcpToolVisibleToCaller } from "@tedix/mcp-shared/auth/tool-scopes";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";
import { buildAggregateTediTools } from "./aggregate-tedis";
import { MEMORY_SEARCH_SCHEMA } from "./aggregate-tedis-memory";
import { SKILL_WORKFLOW_TOOLS } from "./aggregate-tedis-skill-workflows";

describe("aggregate tool access", () => {
	const entries = [{ slug: "cto", namespace: "cto", tediId: "cto-id" }];
	const env = { MCP_URL: "https://mcp.tedix.dev" } as CloudflareEnv;
	const tools = buildAggregateTediTools(entries, env, "service");
	const byId = new Map(tools.map((tool) => [tool.toolId, tool]));

	it("omits only the duplicate Work read from the external agent catalog", () => {
		const duplicate = "cto__get_work_items_by_id";
		expect(byId.has(duplicate)).toBe(true);
		expect(
			buildAggregateTediTools(entries, env, "external_agent").map(
				(tool) => tool.toolId,
			),
		).toEqual([...byId.keys()].filter((id) => id !== duplicate));
	});

	function visible(id: string, ...scopes: string[]) {
		return isMcpToolVisibleToCaller(byId.get(id)!, "cto", undefined, {
			authType: "oauth",
			scopes,
		});
	}

	it("publishes a named tedi's task file reader with Work read access", () => {
		const id = "cto__get_work_item_file";
		expect(byId.get(id)?.config).toMatchObject({
			endpoint: "workItems/getTaskFile",
		});
		expect(visible(id)).toBe(false);
		expect(visible(id, "mcp:work.read")).toBe(true);
	});

	it("discovers import group reads and fences import writes to the named tedi credential", () => {
		expect(byId.get("cto__list_work_cases")?.config).toMatchObject({
			endpoint: "workItems/listCases",
		});
		expect(visible("cto__list_work_cases", "mcp:work.read")).toBe(true);
		expect(byId.get("cto__import_tasks")?.config).toMatchObject({
			endpoint: "workItems/importTasks",
			_credentialDerivedTediActor: true,
			staticParams: { __tedixOmitAggregateTediId: true },
		});
		expect(byId.get("cto__import_tasks")?.meta).toMatchObject({
			"com.tedix/policy": {
				riskTier: "high_impact_write",
				blastRadius: "tenant",
			},
		});
		expect(visible("cto__import_tasks", "mcp:work.read")).toBe(false);
		expect(visible("cto__import_tasks", "mcp:work.write")).toBe(true);
	});

	it.each([
		"cto__create_work_item",
		"cto__update_work_item",
		"cto__cancel_work_item",
	])("%s requires Work write access or trusted service transport", (id) => {
		expect(visible(id)).toBe(false);
		expect(visible(id, "mcp:work.read")).toBe(false);
		expect(visible(id, "mcp:work.write")).toBe(true);
		expect(
			isMcpToolVisibleToCaller(byId.get(id)!, "cto", undefined, {
				authType: "service",
			}),
		).toBe(true);
	});

	it.each([
		"cto__list_tedi_email_threads",
		"cto__read_tedi_email_thread",
		"cto__search_tedi_email",
		"cto__get_tedi_email_attachment",
		"cto__get_tedi_email_message_source",
	])("%s requires messaging read access", (id) => {
		expect(visible(id)).toBe(false);
		expect(visible(id, "mcp:tedis.read")).toBe(false);
		expect(visible(id, "mcp:messaging.read")).toBe(true);
	});
});

describe("search_memory tool input schema", () => {
	const schema = z.fromJSONSchema(
		MEMORY_SEARCH_SCHEMA as z.core.JSONSchema.JSONSchema,
	);

	it("accepts a valid search and hides the injected tediId", () => {
		expect(
			schema.safeParse({ query: "launch", factType: "decision" }).success,
		).toBe(true);
		expect(MEMORY_SEARCH_SCHEMA.properties).not.toHaveProperty("tediId");
	});

	it.each([
		["topK above 50", { query: "x", topK: 100 }],
		["minConfidence above 1", { query: "x", minConfidence: 2 }],
		["an unknown factType", { query: "x", factType: "bogus" }],
		["an empty query", { query: "" }],
	])("rejects %s", (_name, input) => {
		expect(schema.safeParse(input).success).toBe(false);
	});
});

it.each([
	{
		name: "get_skill_workflow_status",
		validInput: { runId: "run-1" },
		invalidInput: {},
	},
	{
		name: "list_skill_workflow_history",
		validInput: { status: "completed" },
		invalidInput: { status: "unknown" },
	},
])("$name validates inputs and supplies a valid layout", (testCase) => {
	const tool = SKILL_WORKFLOW_TOOLS.find(({ name }) => name === testCase.name)!;
	const schema = z.fromJSONSchema(
		tool.inputSchema as z.core.JSONSchema.JSONSchema,
	);

	expect(schema.safeParse(testCase.validInput).success).toBe(true);
	expect(schema.safeParse(testCase.invalidInput).success).toBe(false);
	expect(validateSpec(tool.layoutSpec as never).valid).toBe(true);
});
