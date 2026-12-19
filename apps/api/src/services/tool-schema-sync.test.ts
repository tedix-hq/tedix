import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import type { ToolSchemaSyncInput } from "@tedix/api-contract/contracts/tool-schema-sync";
import * as toolJsonSchema from "@tedix/api-contract/utils/tool-json-schema";
import { apps, appTools, type AppTool } from "@tedix/db/schema";
import { isMcpToolVisibleToCaller } from "@tedix/mcp-shared/auth/tool-scopes";
import { describe, expect, it, vi } from "vite-plus/test";
import * as z from "zod";
import { createApiSqliteFixture } from "../rpc/routers/__tests__/api-sqlite";
import { pruneRetiredToolProjections } from "./tool-projection-sync";
import { planToolSchemaSyncProjection } from "./tool-schema-sync-plan";
import { runToolSchemaSync } from "./tool-schema-sync";

const TEST_ADMIN_APP_ID = "5eed0020-0000-4000-8000-000000000020";

function rpcTool(
	toolId: string,
	endpoint: string,
	overrides: Partial<AppTool> = {},
) {
	return {
		id: `tool-${toolId}`,
		appId: TEST_ADMIN_APP_ID,
		toolId,
		title: toolId,
		toolTypeId: "rpc",
		inputSchema: {
			type: "object",
			properties: {},
			additionalProperties: false,
		},
		...overrides,
		config: { transport: "rpc", endpoint, ...overrides.config },
	};
}

function makeFixture(rows: ReturnType<typeof rpcTool>[] = []) {
	const { db, seed } = createApiSqliteFixture({ maxBoundParams: 100 });
	seed(apps, [
		{
			id: TEST_ADMIN_APP_ID,
			organizationId: "org-test",
			name: "Tedix",
			slug: "tedix",
		},
	]);
	seed(appTools, rows);
	return {
		db,
		tools: () => db.query.appTools.findMany(),
		sync: (options: ToolSchemaSyncInput = {}) =>
			runToolSchemaSync(db, { apply: true, ...options }),
	};
}

async function synchronizedTool() {
	const fixture = makeFixture([rpcTool("get_tedis_status", "tedis/getStatus")]);
	await fixture.sync();
	const [row] = await fixture.tools();
	return { ...row!, schemaSyncedAt: null };
}

describe("schema-only sync", () => {
	it("rethrows a transient provenance write failure so the workflow can retry", async () => {
		const fixture = makeFixture([await synchronizedTool()]);
		vi.spyOn(fixture.db, "batch").mockRejectedValue(
			new Error('Failed query: update "app_tools"', {
				cause: new Error(
					"D1_ERROR: internal error; reference = fictional [code: 7500]",
				),
			}),
		);
		await expect(fixture.sync()).rejects.toThrow("Failed query");
	});

	it("does not certify provenance or write a partial projection when conversion fails", async () => {
		const row = await synchronizedTool();
		const fixture = makeFixture([{ ...row, inputSchema: { type: "object" } }]);
		const before = await fixture.tools();
		const outputConverter = vi
			.spyOn(toolJsonSchema, "zodToStructuredOutputJsonSchema")
			.mockImplementation(() => {
				throw new Error("unsupported contract output");
			});
		const inputConverter = vi
			.spyOn(toolJsonSchema, "zodToToolInputJsonSchema")
			.mockImplementation(() => {
				throw new Error("unsupported contract input");
			});
		try {
			const result = await fixture.sync();
			// Both columns fail, but the tool is one skipped item, so the summary
			// counts never exceed the total.
			expect(result.items).toEqual([
				expect.objectContaining({
					status: "converterUnsupported",
					message:
						"inputSchema: unsupported contract input; outputSchema: unsupported contract output",
				}),
			]);
			expect(result.skipped).toBe(1);
			expect(await fixture.tools()).toEqual(before);
		} finally {
			outputConverter.mockRestore();
			inputConverter.mockRestore();
		}
	});

	it("limits content writes without blocking bookkeeping or touching tools outside the allowlist", async () => {
		const row = await synchronizedTool();
		const first = rpcTool("a_drifted", "tedis/getStatus");
		const second = rpcTool("b_drifted", "tedis/getStatus");
		const excluded = rpcTool("excluded", "missing/router");
		const fixture = makeFixture([
			first,
			second,
			excluded,
			{ ...row, toolId: "z_stale" },
		]);
		const before = await fixture.tools();

		const result = await fixture.sync({
			toolIds: [first.toolId, second.toolId, "z_stale"],
			limit: 1,
		});

		expect(result.items.map(({ toolId, status }) => [toolId, status])).toEqual([
			[first.toolId, "updated"],
			[second.toolId, "skipped"],
			["z_stale", "inSync"],
		]);
		expect(await fixture.tools()).toEqual(
			expect.arrayContaining([
				before.find(({ id }) => id === second.id),
				before.find(({ id }) => id === excluded.id),
				expect.objectContaining({
					id: row.id,
					updatedAt: row.updatedAt,
					schemaSyncedAt: expect.any(String),
					schemaSourceHash: row.schemaSourceHash,
				}),
			]),
		);
	});

	it.each([
		{ pruneStale: true, status: "deleted", remaining: ["external"] },
		{
			pruneStale: false,
			status: "noContract",
			remaining: ["external", "stale"],
		},
	])(
		"applies the stale-tool pruning policy ($pruneStale)",
		async ({ pruneStale, status, remaining }) => {
			const fixture = makeFixture([
				rpcTool("stale", "tedis/probeRemovedRuntime"),
				rpcTool("external", "tedis/probeRemovedRuntime", {
					config: { transport: "external" },
				}),
			]);
			expect((await fixture.sync({ pruneStale })).items).toEqual([
				expect.objectContaining({ toolId: "stale", status }),
			]);
			expect(
				(await fixture.tools()).map(({ toolId }) => toolId).sort(),
			).toEqual(remaining);
		},
	);

	it("injects the caller organization only for caller-scoped routes", async () => {
		const fixture = makeFixture([
			rpcTool("list_members", "members/listMembers"),
			rpcTool("cancel_organization", "organizations/cancel"),
		]);
		await fixture.sync();
		const rows = await fixture.tools();
		expect(
			rows.find(({ toolId }) => toolId === "list_members")?.config,
		).toHaveProperty("injectOrganizationId", true);
		expect(
			rows.find(({ toolId }) => toolId === "cancel_organization")?.config,
		).toEqual(expect.not.objectContaining({ injectOrganizationId: true }));
	});
});

it("retains oneOf exclusivity in emitted object input schemas", () => {
	const projected = toolJsonSchema.zodToToolInputJsonSchema(
		z.xor([z.object({ left: z.string() }), z.object({ right: z.string() })]),
	);
	const validate = new AjvJsonSchemaValidator().getValidator(projected);
	expect(validate({ left: "valid" }).valid).toBe(true);
	expect(validate({ right: "valid" }).valid).toBe(true);
	expect(validate({ left: "valid", right: "valid" }).valid).toBe(false);
	expect(validate({}).valid).toBe(false);
});

describe("tool projection", () => {
	it.each([
		{ name: "a new row", rows: [] },
		{
			name: "a stored row without opt-in",
			rows: [rpcTool("get_organization", "organizations/get")],
		},
		{
			name: "a stored row with a truthy non-boolean opt-in",
			rows: [
				rpcTool("get_organization", "organizations/get", {
					config: { nativeDirect: "true" },
				}),
			],
		},
	])("does not enable native transport for $name", async ({ rows }) => {
		const fixture = makeFixture(rows);
		await fixture.sync({
			mode: "projection",
			endpoints: ["organizations/get"],
		});
		const [projected] = await fixture.tools();
		expect(projected?.config).toMatchObject({ endpoint: "organizations/get" });
		expect(projected?.config).not.toHaveProperty("nativeDirect");
	});

	it("fails closed when an explicit projection router resolves no contracts", async () => {
		await expect(
			makeFixture().sync({
				mode: "projection",
				apply: false,
				router: "missingRouter",
			}),
		).rejects.toThrow(
			'Explicit tool projection resolved no contract endpoints for router "missingRouter"',
		);
	});

	it("keeps retired and RPC-only endpoints out of full, router and explicit repair plans", () => {
		const retired = ["tokenExchange/exchange", "plugins/events/emit"];
		const rpcOnly = [
			"workItems/closeoutDelegated",
			"workItems/copySettledAttemptSteps",
		];
		const endpoints = [...retired, ...rpcOnly];
		const full = planToolSchemaSyncProjection({}, TEST_ADMIN_APP_ID);
		const work = planToolSchemaSyncProjection(
			{ router: "workItems" },
			TEST_ADMIN_APP_ID,
		);
		for (const endpoint of endpoints)
			expect(full.endpoints).not.toContain(endpoint);
		for (const endpoint of rpcOnly)
			expect(work.endpoints).not.toContain(endpoint);
		expect(
			planToolSchemaSyncProjection(
				{ endpoints, includeInternal: true },
				TEST_ADMIN_APP_ID,
			).endpoints,
		).toEqual([]);
	});

	it("prunes retired RPC tools once and preserves active and external bindings", async () => {
		const fixture = makeFixture([
			rpcTool("old_exchange_name", "tokenExchange/exchange"),
			rpcTool("events_emit", "plugins/events/emit"),
			rpcTool("track_widget_lifecycle", "analytics/trackWidgetLifecycle"),
			rpcTool("external_exchange", "tokenExchange/exchange", {
				config: { transport: "external" },
			}),
		]);
		await pruneRetiredToolProjections(fixture.db, TEST_ADMIN_APP_ID);
		expect((await fixture.tools()).map(({ toolId }) => toolId).sort()).toEqual([
			"external_exchange",
			"track_widget_lifecycle",
		]);
		expect(
			await pruneRetiredToolProjections(fixture.db, TEST_ADMIN_APP_ID),
		).toBe(0);
	});

	it("keeps published names distinct and stable across full and scoped plans", () => {
		const full = planToolSchemaSyncProjection({}, TEST_ADMIN_APP_ID);
		const scoped = planToolSchemaSyncProjection(
			{ router: "organizations" },
			TEST_ADMIN_APP_ID,
		);
		const endpoint = "organizations/removeCustomDomain";
		expect(full.toolIds[endpoint]).toBe("remove_organizations_custom_domain");
		expect(scoped.toolIds[endpoint]).toBe(full.toolIds[endpoint]);
		expect(full.toolIds["tedis/removeCustomDomain"]).toBe(
			"remove_tedis_custom_domain",
		);
	});

	it.each([
		{ router: "tediConsole" },
		{ router: "tenantBehavioralEvals" },
		{ router: "mcpCredentials" },
		{
			endpoints: [
				"projects/listHealthJudgments",
				"projects/recordHealthJudgment",
			],
		},
		{
			endpoints: [
				"cognitiveRuntime/createRedactedArtifactRevision",
				"cognitiveRuntime/getArtifactReleaseReview",
				"cognitiveRuntime/approveArtifactRelease",
				"cognitiveRuntime/revokeArtifactRelease",
			],
		},
	])(
		"keeps internal and human-only procedures out of repair plans (%j)",
		(scope) => {
			expect(
				planToolSchemaSyncProjection(
					{ ...scope, includeInternal: true },
					TEST_ADMIN_APP_ID,
				).endpoints,
			).toEqual([]);
		},
	);

	it("projects outbound author and reviewer tools without exposing human decisions or personal mail", () => {
		const plan = planToolSchemaSyncProjection(
			{
				endpoints: [
					"workInteractions/outbound/submit",
					"workInteractions/outbound/review",
					"workInteractions/outbound/act",
					"workInteractions/outbound/checkOutcome",
					"workInteractions/outbound/profile",
					"workInteractions/outbound/importSentStyle",
					"workInteractions/outbound/accounts",
				],
			},
			TEST_ADMIN_APP_ID,
		);
		expect(Object.values(plan.toolIds).sort()).toEqual([
			"review_outbound_draft",
			"submit_outbound_draft",
		]);
	});

	it("allows host session startup without exposing direct session or credential operations", () => {
		const { endpoints, toolIds } = planToolSchemaSyncProjection(
			{ router: "externalAgentIdentity", includeInternal: true },
			TEST_ADMIN_APP_ID,
		);
		expect(toolIds["externalAgentIdentity/openOwnerHostSession"]).toBe(
			"start_external_agent_session_for_host",
		);
		for (const operation of [
			"resolveOwnerHostSession",
			"openSession",
			"authorizeWorkloadSession",
			"issueMcpCredential",
			"resolveSessionAuth",
			"recordVerifiedMcpExecution",
		]) {
			expect(endpoints).not.toContain(`externalAgentIdentity/${operation}`);
		}
	});

	it("projects only the machine proof capability from MCP governance", () => {
		expect(
			planToolSchemaSyncProjection(
				{ router: "mcpGovernance", includeInternal: true },
				TEST_ADMIN_APP_ID,
			).endpoints,
		).toEqual(["mcpGovernance/prepareMachineIdentityProbe"]);
	});

	it.each([
		{
			endpoint: "tedis/getStatus",
			toolId: "get_status_everywhere",
			overrideBoth: true,
		},
		{
			endpoint: "workflows/listRuns",
			toolId: "list_runs",
			overrideBoth: false,
		},
	])(
		"rejects a collision on $toolId before writing",
		async ({ endpoint, toolId, overrideBoth }) => {
			const fixture = makeFixture();
			await expect(
				fixture.sync({
					mode: "projection",
					endpoints: ["workflows/getStatus", endpoint],
					toolIdOverrides: {
						"workflows/getStatus": toolId,
						...(overrideBoth ? { [endpoint]: toolId } : {}),
					},
				}),
			).rejects.toThrow(`TOOL_ID_COLLISION: "${toolId}"`);
			expect(await fixture.tools()).toEqual([]);
		},
	);

	it("repairs stored write classifications for POST reads without downgrading writes", async () => {
		const stalePolicy = {
			riskTier: "bounded_write",
			blastRadius: "single_resource",
		};
		const reads = ["history", "resolve"];
		const fixture = makeFixture(
			reads.map((read) =>
				rpcTool(`legacy_${read}`, `routingMode/${read}`, {
					annotations: { readOnlyHint: false },
					writeCapability: "write",
					meta: { "com.tedix/policy": stalePolicy },
				}),
			),
		);
		await fixture.sync({
			mode: "projection",
			endpoints: [
				"routingMode/history",
				"routingMode/resolve",
				"routingMode/set",
			],
		});
		const rows = await fixture.tools();
		for (const read of reads) {
			expect(rows.find(({ id }) => id === `tool-legacy_${read}`)).toMatchObject(
				{
					annotations: { readOnlyHint: true },
					writeCapability: "read",
					meta: {
						"com.tedix/policy": { riskTier: "read", blastRadius: "none" },
					},
				},
			);
		}
		expect(
			rows.find(({ toolId }) => toolId === "set_routing_mode"),
		).toMatchObject({
			annotations: { readOnlyHint: false },
			writeCapability: "write",
		});
	});

	it("preserves reviewed write policies and refuses to overwrite one on a projected read", async () => {
		const curated = {
			riskTier: "bounded_write",
			blastRadius: "single_resource",
			reviewedBy: "operator",
		};
		const meta = { "com.tedix/policy": curated };
		const read = rpcTool("expertise_memory_graph", "memoryGraph/expertise", {
			writeCapability: "read",
			meta,
		});
		const write = rpcTool(
			"request_card_changes",
			"workInteractions/requestCardChanges",
			{ writeCapability: "write", meta },
		);
		const fixture = makeFixture([read, write]);
		const before = await fixture.tools();
		const { items } = await fixture.sync({
			mode: "projection",
			endpoints: [
				"memoryGraph/expertise",
				"workInteractions/requestCardChanges",
			],
		});
		expect(items).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ toolUuid: read.id, status: "failed" }),
				expect.objectContaining({ toolUuid: write.id, status: "updated" }),
			]),
		);
		const rows = await fixture.tools();
		expect(rows.find(({ id }) => id === read.id)).toEqual(
			before.find(({ id }) => id === read.id),
		);
		expect(rows.find(({ id }) => id === write.id)?.meta).toMatchObject(meta);
	});
});

it.each([
	["workInteractions/listCliInboxProjection", ["mcp:messaging.read"], true],
	["workInteractions/listCliInboxProjection", ["mcp:work.read"], false],
	["workInteractions/listCliInboxProjection", [], false],
	["unknown/listCliProjection", ["mcp:work.read"], false],
] as const)(
	"checks scope for read projection %s with %j",
	(endpoint, scopes, visible) => {
		expect(
			isMcpToolVisibleToCaller(
				{
					toolId: endpoint.startsWith("workInteractions/")
						? "list_work_interaction_cli_rows"
						: "list_unknown_projection",
					toolTypeId: "rpc",
					config: { endpoint },
				},
				"org_alias",
				undefined,
				{ authType: "oauth", scopes: [...scopes] },
			),
		).toBe(visible);
	},
);
