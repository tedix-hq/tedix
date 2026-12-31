import { ownerToolApproval } from "./owner-tool-approval";
import { describe, expect, it, vi } from "vite-plus/test";
import { createExecutionRefs } from "./codemode-credit-admission";
import * as gateway from "./gateway-guard";
import { buildCatalogProvider } from "./codemode-catalog-provider";
import { withLegacyNamespaceAliases } from "./codemode-namespace-aliases";
import { buildNamespaceGroups } from "./codemode-namespace-groups";
import { agentTransportPolicyStub } from "./organization-approval-policy.test-helper";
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
	row("tedix__list_work_items", "workItems/list"),
];

const context = {
	appSlug: "tedix",
	loadedTools: new Map(ROWS.map((entry) => [entry.toolId, entry])),
	callerIdentity: { authType: "service" },
} as unknown as ServerContext;

describe("platform product namespaces in Code Mode", () => {
	it("limits retired aliases to their original non-staff tools", () => {
		const groups = buildNamespaceGroups(context, undefined, {} as never);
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
		expect(aliased.get("agent")!.fns.get_agent_session_lessons).toBe(
			aliased.get("tedis")!.fns.get_agent_session_lessons,
		);
	});

	it("hides retired namespaces but answers released CLI searches and descriptions", async () => {
		const provider = buildCatalogProvider(context, undefined);
		const tools = provider.tools as Record<
			string,
			{ execute: (input: unknown) => Promise<unknown> }
		>;
		const counts = await tools.list_namespaces!.execute({ countsOnly: true });
		expect(counts).toMatchObject({ tedis: 3, platform: 1 });
		expect(counts).not.toHaveProperty("agent");
		expect(counts).not.toHaveProperty("tedi");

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

	it("binds the same RPC defaults at approval and direct replay", async () => {
		const tool = row("tedix__list_work_items", "workItems/list");
		tool.inputSchema = {
			type: "object",
			properties: {
				min: { type: "integer", default: 0 },
				max: { type: ["integer", "null"], default: null },
			},
		} as AppTool["inputSchema"];
		const groups = buildNamespaceGroups(
			{
				...context,
				loadedTools: new Map([[tool.toolId, tool]]),
			} as ServerContext,
			undefined,
			createExecutionRefs(),
		);
		const admit = vi
			.spyOn(gateway, "admitGatewayCall")
			.mockRejectedValue(new Error("stop at admission"));
		try {
			const requestOwnerToolApproval = vi.fn(async () => ({
				approved: false,
				status: "pending",
				approvalRequestId: "request",
				url: "https://example.test",
			}));
			const agent = {
				app: { organizationId: "example-org" },
				appSlug: "example",
				callerIdentity: { authType: "user", userId: "requester" },
				apiClient: { mcpGovernance: { requestOwnerToolApproval } },
			} as unknown as ServerContext;
			for (const input of [{ tediId: "another-target" }, { min: "5" }]) {
				await expect(
					groups.get("work")!.fns.list_work_items!(input),
				).rejects.toThrow("stop at admission");
				const result = await ownerToolApproval(
					agent,
					tool,
					admit.mock.calls.at(-1)![0].approval,
				);
				expect(result?.content[0]).toMatchObject({
					text: expect.stringContaining("No approval was requested"),
				});
			}
			expect(requestOwnerToolApproval).not.toHaveBeenCalled();
			const replay = jsonSchemaToInputSchema(tool.inputSchema, {
				toolId: tool.toolId,
				lenient: false,
			});
			for (const input of [{}, { min: 5 }]) {
				await expect(
					groups.get("work")!.fns.list_work_items!(input),
				).rejects.toThrow("stop at admission");
				const call = admit.mock.calls.at(-1)![0];
				await ownerToolApproval(agent, tool, call.approval);
				expect(requestOwnerToolApproval).toHaveBeenLastCalledWith(
					expect.objectContaining({ args: call.args }),
				);
				const checked = await replay["~standard"].validate(input);
				expect(checked).toEqual({ value: call.approval?.args });
				expect(call.args).toEqual(call.approval?.args);
			}
		} finally {
			admit.mockRestore();
		}
	});

	it("asks for the person in a workspace chat when a tedi's Code Mode call needs approval", async () => {
		const tool = {
			...row("tedix__remove_member", "organizations/removeMember"),
			annotations: { destructiveHint: true },
			writeCapability: "destructive",
		} as AppTool;
		const approvalRequestId = "11111111-1111-4111-8111-111111111111";
		const requestOwnerToolApproval = vi.fn(async (_input: unknown) => ({
			approved: false,
			status: "pending",
			approvalRequestId,
			url: `https://os.example.test/work?approval=${approvalRequestId}`,
		}));
		const refs = createExecutionRefs();
		refs.approvalExtra = { _meta: { "tedix/workspace-viewer": "signed" } };
		const groups = buildNamespaceGroups(
			{
				...context,
				app: { organizationId: "example-org" },
				env: {},
				appMetadata: {},
				callerIdentity: {
					authType: "tedi",
					tediId: "tedi-1",
					userId: "machine-client",
					organizationId: "example-org",
					scopes: ["mcp:*"],
				},
				apiClient: {
					mcpGovernance: {
						requestOwnerToolApproval,
						resolveAgentTransportPolicy: agentTransportPolicyStub({
							autonomy: { version: 1, maxRisk: "medium" },
						}),
					},
				},
				loadedTools: new Map([[tool.toolId, tool]]),
			} as unknown as ServerContext,
			undefined,
			refs,
		);
		const [group] = [...groups.values()].filter((g) => g.fns.remove_member);
		const outcome = await group!.fns.remove_member!({}).then(
			(result) => JSON.stringify(result),
			(error: Error) => error.message,
		);
		expect(outcome).toContain(
			`Human approval required. Request ${approvalRequestId} (pending): https://`,
		);
		expect(requestOwnerToolApproval).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				requestingTedi: expect.objectContaining({ workspaceViewer: "signed" }),
			}),
		);
	});

	it("rejects inputs nested under args and names the wrapper", async () => {
		const groups = buildNamespaceGroups(context, undefined, {} as never);
		await expect(
			groups.get("work")!.fns.list_work_items!({ args: { id: "x" } }),
		).rejects.toThrow(/\bargs\b/);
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
