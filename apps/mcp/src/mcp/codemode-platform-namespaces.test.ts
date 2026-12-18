import { describe, expect, it } from "vite-plus/test";
import { buildCatalogProvider } from "./codemode-catalog-provider";
import { withLegacyNamespaceAliases } from "./codemode-namespace-aliases";
import { buildNamespaceGroups } from "./codemode-namespace-groups";
import type { AppTool, ServerContext } from "./server-context";
import { jsonSchemaToInputSchema } from "./utils/schema";
import type { ToolJsonSchema } from "@tedix/api-contract/schemas/tools";

function row(toolId: string, endpoint: string): AppTool {
	return {
		id: `row-${toolId}`,
		toolId,
		title: toolId,
		description: `${toolId} description`,
		toolTypeId: "rpc",
		inputSchema: { type: "object", properties: {} },
		outputSchema: null,
		config: { transport: "rpc", endpoint },
		enabled: true,
	} as unknown as AppTool;
}

const ROWS = [
	row("tedix__list_tedis", "tedis/list"),
	row("tedix__list_tedi_email_addresses", "tediEmail/listAddresses"),
	// A staff tool is in `platform` whatever its router, with no retired alias.
	row(
		"tedix__list_tedi_email_address_requests",
		"tediEmail/listAddressRequests",
	),
	row("tedix__get_agent_session_lessons", "agentTurnTriage/getSessionLessons"),
	row("tedix__list_apps", "apps/list"),
	row("tedix__list_app_tools", "appTools/list"),
	row("tedix__get_org_usage", "orgUsage/get"),
	row("tedix__list_workflow_runs", "workflows/listRuns"),
	row("tedix__list_work_items", "workItems/list"),
];

const context = {
	appSlug: "tedix",
	loadedTools: new Map(ROWS.map((entry) => [entry.toolId, entry])),
	callerIdentity: { authType: "service" },
} as unknown as ServerContext;

describe("platform product namespaces in Code Mode", () => {
	it("lists one namespace per product noun", async () => {
		const provider = buildCatalogProvider(context, undefined);
		const tools = provider.tools as Record<
			string,
			{ execute: (input: unknown) => Promise<unknown> }
		>;
		const counts = (await tools.list_namespaces!.execute({
			countsOnly: true,
		})) as Record<string, number>;
		for (const host of ["codemode", "flow", "ui"]) delete counts[host];
		expect(counts).toEqual({
			tedis: 3,
			apps: 2,
			organizations: 1,
			platform: 1,
			skills: 1,
			work: 1,
		});
	});

	it("keeps retired namespaces callable without listing them", async () => {
		const refs = {} as never;
		const groups = buildNamespaceGroups(context, undefined, refs);
		expect([...groups.keys()].sort()).toEqual([
			"apps",
			"organizations",
			"platform",
			"skills",
			"tedis",
			"work",
		]);
		const aliased = withLegacyNamespaceAliases(
			context,
			undefined,
			new Set(),
			groups,
		);
		expect(Object.keys(aliased.get("agent")!.fns)).toEqual([
			"get_agent_session_lessons",
		]);
		expect(Object.keys(aliased.get("tedi")!.fns)).toEqual([
			"list_tedi_email_addresses",
		]);
		expect(Object.keys(aliased.get("app")!.fns)).toEqual(["list_app_tools"]);
		expect(aliased.has("tedis")).toBe(true);
		expect(aliased.get("agent")!.fns.get_agent_session_lessons).toBe(
			groups.get("tedis")!.fns.get_agent_session_lessons,
		);
	});

	it("answers released CLIs that search and describe a retired namespace", async () => {
		const provider = buildCatalogProvider(context, undefined);
		const tools = provider.tools as Record<
			string,
			{ execute: (input: unknown) => Promise<unknown> }
		>;
		const search = (await tools.search!.execute({
			query: "get_agent_session_lessons",
			namespace: "agent",
			limit: 100,
			includeOutputSchema: true,
		})) as { results: Array<{ callable: string }> };
		expect(search.results.map((row) => row.callable)).toEqual([
			"agent.get_agent_session_lessons",
		]);
		expect(
			await tools.describe!.execute({
				callable: "agent.get_agent_session_lessons",
			}),
		).toMatchObject({ callable: "agent.get_agent_session_lessons" });
		await expect(
			tools.describe!.execute({ callable: "agent.list_tedis" }),
		).rejects.toThrow("not exposed");
	});

	it("rejects inputs nested under args and names the wrapper", async () => {
		const groups = buildNamespaceGroups(context, undefined, {} as never);
		await expect(
			groups.get("work")!.fns.list_work_items!({ args: { id: "x" } }),
		).rejects.toThrow("pass inputs at the top level, not under args");
	});

	it("keeps shared definitions that projected properties reference", () => {
		const runner = row("tedix__run_workflow", "skills/runWorkflow");
		runner.inputSchema = {
			type: "object",
			$defs: {
				json: {
					anyOf: [
						{ type: "string" },
						{ type: "object", additionalProperties: { $ref: "#/$defs/json" } },
					],
				},
			},
			properties: {
				params: {
					type: "object",
					additionalProperties: { $ref: "#/$defs/json" },
				},
			},
		} as AppTool["inputSchema"];
		const groups = buildNamespaceGroups(
			{
				...context,
				loadedTools: new Map([[runner.toolId, runner]]),
			} as ServerContext,
			undefined,
			{} as never,
		);
		const schema = groups.get("skills")!.schemas.run_workflow!.inputSchema;
		const checked = jsonSchemaToInputSchema(schema as ToolJsonSchema, {
			toolId: "skills.run_workflow",
			lenient: false,
		})["~standard"].validate({ params: { mode: { nested: "report" } } });
		expect(checked).not.toHaveProperty("issues");
	});
});
