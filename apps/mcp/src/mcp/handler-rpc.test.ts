import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ZodType } from "zod";
import { buildAggregateTediTools } from "./aggregate-tedis";
import { buildHomeSurfaceTools } from "./home-surface-tools";
import { ToolHandler } from "./handler";
import type { ToolExecutionContext } from "./handler-types";

afterEach(() => vi.restoreAllMocks());

function ctx(
	config: Record<string, unknown>,
	fetch: (request: Request) => Response | Promise<Response> = () =>
		Response.json({ json: {} }),
): ToolExecutionContext<ToolConfig> {
	return {
		appId: "app_1",
		app: {
			id: "app_1",
			slug: "test",
			name: "Test",
			organizationId: "org_1",
		} as ToolExecutionContext["app"],
		appCapabilities: {},
		env: {
			ENVIRONMENT: "test",
			API_URL: "https://api.example.test",
			API_SERVICE: { fetch: async (request: Request) => fetch(request) },
		} as unknown as CloudflareEnv,
		config: { transport: "rpc", ...config } as ToolConfig,
		toolId: "create_secret",
		requestId: "req_1",
		traceId: "trace_1",
		executionId: "exec_1",
		callerIdentity: {
			authType: "tedi",
			tediId: "tedi_1",
			organizationId: "org_1",
		},
	};
}

it("posts an aggregate Work comment with the author in the headers only", async () => {
	const tool = buildAggregateTediTools(
		[{ slug: "support", tediId: "selected_tedi", organizationId: "org_1" }],
		{ MCP_URL: "https://mcp.example.test" } as CloudflareEnv,
	).find(({ toolId }) => toolId === "support__add_work_item_comment");
	expect(tool).toBeDefined();
	const input = {
		id: "e6b2feb1-18fa-4014-88a9-d031859e5b2c",
		body: "Daily scorecard",
		metadata: { factory: "support" },
	};
	const apiFetch = vi.fn((_request: Request) => Response.json({ json: {} }));
	const context = {
		...ctx(tool!.config!, apiFetch),
		toolId: tool!.toolId,
		toolInputSchema: tool!.inputSchema!,
	};

	await new ToolHandler().execute(input, context);

	const [request] = apiFetch.mock.calls[0]!;
	expect(new URL(request.url).pathname).toBe("/rpc/workItems/addComment");
	expect(request.headers.get("X-Tedix-Tedi-Id")).toBe("tedi_1");
	const { json } = await request.json<{ json: unknown }>();
	const schema = procedureInputSchema(workItemsContract.addComment) as ZodType;
	expect(schema.parse(json)).toEqual(input);
});

it.each([
	{
		endpoint: "workItems/list",
		toolId: "tedix__list_work_items",
		schema: { type: "object", additionalProperties: true },
		filters: {
			projectId: "e6b2feb1-18fa-4014-88a9-d031859e5b2c",
			disposition: "accepted",
			includeReadiness: false,
			offset: 0,
		},
	},
	{
		endpoint: "workAgentSessions/listRequests",
		toolId: "tedix_unified_tedix__list_agent_session_requests",
		schema: undefined,
		filters: { harness: "codex", order: "newest" },
	},
])(
	"sends only declared RPC filters to $endpoint despite a missing or permissive tool schema",
	async ({ endpoint, toolId, schema, filters }) => {
		const input = { ...filters, limit: 5 };
		const apiFetch = vi.fn((_request: Request) =>
			Response.json({ json: { data: [] } }),
		);
		const context = ctx(
			{
				endpoint,
				injectOrganizationId: true,
				staticParams: { userId: "unused" },
			},
			apiFetch,
		);
		context.toolId = toolId;
		context.toolInputSchema = schema;

		await new ToolHandler().execute(input, context);

		const [request] = apiFetch.mock.calls[0]!;
		expect(new URL(request.url).pathname).toBe(`/rpc/${endpoint}`);
		expect(request.headers.get("X-Tedix-Org-Id")).toBe("org_1");
		expect(await request.json()).toEqual({ json: input });
	},
);

it("sends a mistaken Work filter to the API and names the accepted ones", async () => {
	const apiFetch = vi.fn((_request: Request) =>
		Response.json(
			{
				json: {
					code: "BAD_REQUEST",
					message:
						'Input validation failed: (root): Unrecognized key: "query"; received keys: [query]',
				},
			},
			{ status: 400 },
		),
	);
	const context = ctx(
		{ endpoint: "workItems/list", staticParams: { userId: "unused" } },
		apiFetch,
	);
	context.toolId = "tedix__list_work_items";
	context.toolInputSchema = {
		type: "object",
		properties: { titleContains: { type: "string" }, _fields: {} },
	};

	const result = await new ToolHandler().execute({ query: "plants" }, context);

	expect(await apiFetch.mock.calls[0]![0].json()).toEqual({
		json: { query: "plants" },
	});
	expect(result).toMatchObject({
		status: 400,
		data: {
			message: expect.stringMatching(/This tool accepts: titleContains$/),
		},
	});
});

it("preserves the API page of paused tedis and its pagination", async () => {
	const input = { status: "paused", limit: 1, offset: 1 };
	const page = {
		data: [{ id: "paused_tedi", status: "paused" }],
		pagination: { limit: 1, offset: 1, total: 3, hasMore: true },
	};
	const context = ctx({ endpoint: "tedis/list" }, async (request) => {
		expect(await request.json()).toMatchObject({ json: input });
		return Response.json({ json: page });
	});
	context.toolId = "list_tedis";

	expect(await new ToolHandler().execute(input, context)).toMatchObject({
		status: 200,
		data: page,
	});
});

it("resolves an exact tedi slug beyond the first page in the served app organization", async () => {
	const organizationId = "e6b2feb1-18fa-4014-88a9-d031859e5b2c";
	const target = { id: "target_tedi", slug: "z-target" };
	const roster = [
		...Array.from({ length: 100 }, (_, index) => ({
			id: `tedi_${index}`,
			slug: `a-${index}`,
		})),
		{ id: "similar_tedi", slug: `b-${target.slug}` },
		target,
	];
	const context = ctx(
		{ endpoint: "examples/read", allowExplicitTediId: true },
		async (request) => {
			if (new URL(request.url).pathname === "/rpc/tedis/list") {
				const {
					json: { search = "", limit = 50 },
				} = await request.json<{
					json: { search?: string; limit?: number };
				}>();
				const data =
					request.headers.get("X-Tedix-Org-Id") === organizationId
						? roster
								.filter((tedi) => tedi.slug.includes(search))
								.slice(0, limit)
						: [];
				return Response.json({ json: { data } });
			}
			return Response.json(await request.json());
		},
	);
	context.app = { ...context.app!, organizationId };
	context.callerIdentity = {
		authType: "oauth",
		userId: "user_1",
		organizationId: "org_1",
	};

	const result = await new ToolHandler().execute(
		{ slug: target.slug },
		context,
	);
	expect(result).toMatchObject({ status: 200, data: { tediId: target.id } });
	expect(result.data).not.toHaveProperty("slug");
});

it("passes Work prefixes through to the API while rejecting missing or short ids", async () => {
	const apiFetch = vi.fn(() => Response.json({ json: { events: [] } }));
	const context = ctx({ endpoint: "workItems/listEvents" }, apiFetch);
	const handler = new ToolHandler();

	for (const args of [{}, { id: "e6b2feb" }]) {
		expect(await handler.execute(args, context)).toMatchObject({
			status: 400,
			data: {
				code: "BAD_REQUEST",
				error: expect.stringContaining("in the id field"),
				retryable: false,
			},
		});
	}
	expect(apiFetch).not.toHaveBeenCalled();
	expect(await handler.execute({ id: "e6b2feb1" }, context)).toMatchObject({
		status: 200,
	});
	expect(apiFetch).toHaveBeenCalledOnce();
});

it("adds paging guidance to invalid comment reads and preserves access refusals", async () => {
	const handler = new ToolHandler();
	const context = ctx({ endpoint: "workItems/listComments" }, async () =>
		Response.json(
			{ json: { code: "BAD_REQUEST", message: "Invalid limit" } },
			{ status: 400 },
		),
	);
	const result = await handler.execute({ id: "e6b2feb1", limit: 100 }, context);
	const text = handler.buildTextContent(result, context);
	expect(text).toContain("Invalid limit");
	expect(text).toContain("commentsNextCursor");
	const denied = { code: "FORBIDDEN", message: "Access denied" };
	const restricted = ctx({ endpoint: "workItems/listComments" }, async () =>
		Response.json({ json: denied }, { status: 403 }),
	);
	expect(await handler.execute({ id: "e6b2feb1" }, restricted)).toMatchObject({
		status: 403,
		data: denied,
	});
});

it("uses the selected organization for member lists and keeps invalid targets off the API binding", async () => {
	const selectedId = "e6b2feb1-18fa-4014-88a9-d031859e5b2c";
	const explicitId = "cab2218c-654c-47dc-b404-d20538f39b95";
	const apiFetch = vi.fn(async (request: Request) =>
		Response.json({
			json: {
				target: request.headers.get("X-Tedix-Org-Id"),
				body: await request.json(),
			},
		}),
	);
	const context = ctx(
		{ endpoint: "members/listMembers", injectOrganizationId: true },
		apiFetch,
	);
	context.toolId = "list_members";
	context.callerIdentity = {
		authType: "oauth",
		userId: "user_1",
		organizationId: selectedId,
		scopes: ["platform:admin"],
	};
	const handler = new ToolHandler();

	for (const args of [{ limit: 1 }, { limit: 1, organizationId: explicitId }]) {
		const target = args.organizationId ?? selectedId;
		await expect(handler.execute(args, context)).resolves.toMatchObject({
			status: 200,
			data: { target, body: { json: { limit: 1, organizationId: target } } },
		});
	}

	for (const args of [{ organizationId: null }, { organizationId: "org_1" }]) {
		await expect(handler.execute(args, context)).resolves.toMatchObject({
			status: 400,
			data: {
				code: "BAD_REQUEST",
				error: expect.stringContaining("organizationId"),
			},
		});
	}
	context.callerIdentity.organizationId = undefined;
	await expect(handler.execute({}, context)).resolves.toHaveProperty(
		"status",
		400,
	);
	expect(apiFetch).toHaveBeenCalledTimes(2);
});

describe("API transport retry", () => {
	it("retries heartbeat_work_attempt once after the binding fetch throws", async () => {
		const apiFetch = vi
			.fn()
			.mockRejectedValueOnce(new TypeError("network lost"))
			.mockResolvedValue(Response.json({ json: { ok: true } }));
		const result = await new ToolHandler().execute(
			{ id: "work_1" },
			ctx({ endpoint: "workItems/heartbeatAttempt" }, apiFetch),
		);
		expect(result.status).toBe(200);
		expect(apiFetch).toHaveBeenCalledTimes(2);
	});

	it("does not retry heartbeat_work_attempt on other statuses", async () => {
		const apiFetch = vi.fn(async () =>
			Response.json({ json: { message: "bad" } }, { status: 400 }),
		);
		const result = await new ToolHandler().execute(
			{ id: "work_1" },
			ctx({ endpoint: "workItems/heartbeatAttempt" }, apiFetch),
		);
		expect(result.status).toBe(400);
		expect(apiFetch).toHaveBeenCalledOnce();
	});

	it("keeps one call for other endpoints", async () => {
		const apiFetch = vi.fn().mockRejectedValue(new TypeError("network lost"));
		const result = await new ToolHandler().execute(
			{ id: "e6b2feb1-18fa-4014-88a9-d031859e5b2c" },
			ctx({ endpoint: "workItems/listEvents" }, apiFetch),
		);
		expect(result.status).toBe(502);
		expect(apiFetch).toHaveBeenCalledOnce();
	});
});

describe("native policy dispatch guard", () => {
	it("does not send when approval verification fails and cannot send twice", async () => {
		const apiFetch = vi.fn(async () => Response.json({ json: { ok: true } }));
		const verify = vi
			.fn()
			.mockResolvedValueOnce(false)
			.mockResolvedValueOnce(true)
			.mockResolvedValue(false);
		const context = ctx({ endpoint: "examples/read" }, apiFetch);
		context.expectedNativePolicyRevalidate = verify;
		const handler = new ToolHandler();
		expect((await handler.execute({ id: "one" }, context)).status).toBe(403);
		expect(apiFetch).not.toHaveBeenCalled();
		expect((await handler.execute({ id: "one" }, context)).status).toBe(200);
		expect((await handler.execute({ id: "one" }, context)).status).toBe(403);
		expect(apiFetch).toHaveBeenCalledOnce();
	});
});

it("never delegates a write scope for an approved Home read", async () => {
	const apiFetch = vi.fn((_request: Request) => Response.json({ json: {} }));
	await new ToolHandler().execute(
		{ id: "output_1" },
		{
			...ctx({ endpoint: "osWorkspaces/outputs/get" }, apiFetch),
			toolId: "tedix__get_os_output",
			callerIdentity: {
				authType: "service",
				kernel: true,
				userId: "owner-sub",
				organizationId: "org_1",
				homeApprovedCall: true,
			},
		},
	);

	const [request] = apiFetch.mock.calls[0]!;
	const scopes = request.headers.get("X-Tedix-Tedi-Scopes")?.split(" ");
	expect(scopes).toContain("apps:read");
	expect(scopes).not.toContain("apps:write");
});

it("replaces inherited authority with the exact scopes for an approved share change", async () => {
	const apiFetch = vi.fn((_request: Request) => Response.json({ json: {} }));
	await new ToolHandler().execute(
		{
			shareId: "11111111-2222-4333-8444-555555555555",
			note: "Synthetic share",
		},
		{
			...ctx({ endpoint: "osShares/shares/update" }, apiFetch),
			toolId: "tedix__update_os_share_link",
			callerIdentity: {
				authType: "service",
				kernel: true,
				tediId: "tedi_1",
				organizationId: "org_1",
				scopes: ["mcp:apps.admin", "platform:admin"],
				homeApprovedCall: true,
			},
		},
	);

	const [request] = apiFetch.mock.calls[0]!;
	expect(request.headers.get("X-Tedix-Tedi-Scopes")).toBe("apps:write");
});

it.each([
	{ scopes: ["mcp:memory.read"], expected: "" },
	{
		scopes: ["mcp:memory.admin", "mcp:apps.admin"],
		expected: "mcp:memory.admin",
	},
])(
	"delegates memory governance only when already held on ordinary Home approval",
	async ({ scopes, expected }) => {
		const apiFetch = vi.fn((_request: Request) => Response.json({ json: {} }));
		await new ToolHandler().execute(
			{ limit: 1 },
			{
				...ctx(
					{ endpoint: "memoryEntities/listResolutionProposals" },
					apiFetch,
				),
				toolId: "tedix__list_entity_resolution_proposals",
				callerIdentity: {
					authType: "service",
					kernel: true,
					tediId: "tedi_1",
					organizationId: "org_1",
					scopes,
					homeApprovedCall: true,
				},
			},
		);

		const [request] = apiFetch.mock.calls[0]!;
		expect(request.headers.get("X-Tedix-Tedi-Scopes")).toBe(expected);
	},
);

it.each(["delegated-mcp", "aih-m2m"] as const)(
	"forwards only signed chat dispatch authority to Work activity (%s)",
	async (credentialMode) => {
		const apiFetch = vi.fn((_request: Request) => Response.json({ json: {} }));
		const context = ctx({ endpoint: "workItems/listActivity" }, apiFetch);
		context.toolId = "tedix__list_activity";
		context.requestMeta = {
			"io.tedix/kernelRunId": "trace-only",
			"tedix/workspace-viewer": "signed-sender",
		};
		context.callerIdentity = {
			authType: "tedi",
			tediId: "tedi_1",
			credentialMode,
			...(credentialMode === "delegated-mcp"
				? {
						requestRunId: "child",
						requestRootRunId: "home",
						requestWorkItemId: "work",
					}
				: {}),
		};
		await new ToolHandler().execute({}, context);
		const headers = apiFetch.mock.calls[0]![0].headers;
		expect(headers.get("X-Tedix-Kernel-Run-Id")).toBe("trace-only");
		expect(headers.get("X-Tedix-Workspace-Viewer")).toBe("signed-sender");
		const signed = credentialMode === "delegated-mcp";
		expect(headers.get("X-Tedix-Home-Run-Id")).toBe(signed ? "home" : null);
		expect(headers.get("X-Tedix-Request-Run-Id")).toBe(signed ? "child" : null);
		expect(headers.get("X-Tedix-Request-Work-Item-Id")).toBe(
			signed ? "work" : null,
		);
	},
);

describe("Home read view", () => {
	const run = {
		id: "run_1",
		status: "completed",
		metadata: { source: "chat", secretRuntimeBlob: "internal" },
	};

	async function readRun(toolId: string, input: Record<string, unknown>) {
		const tool = buildHomeSurfaceTools().find(
			(entry) => entry.toolId === toolId,
		)!;
		const context = ctx(
			tool.config as Record<string, unknown>,
			async (request) => {
				const { json } = await request.json<{
					json: Record<string, unknown>;
				}>();
				expect(json).toMatchObject({ runId: run.id });
				expect(json).not.toHaveProperty("view");
				return Response.json({ json: { run } });
			},
		);
		context.toolId = toolId;
		const result = await new ToolHandler().execute(input, context);
		return result.data as { run: { metadata: Record<string, unknown> } };
	}

	it("returns the compact fields only when view is compact", async () => {
		const full = await readRun("home__read_home_run", { runId: "run_1" });
		expect(full.run.metadata).toEqual(run.metadata);
		const compact = await readRun("home__read_home_run", {
			runId: "run_1",
			view: "compact",
		});
		expect(compact.run.metadata).toEqual({ source: "chat" });
	});

	it("keeps the retired _compact name compact for released CLIs", async () => {
		const compact = await readRun("home__read_home_run_compact", {
			runId: "run_1",
		});
		expect(compact.run.metadata).toEqual({ source: "chat" });
	});
});

it("bounds model-visible text from 100 KB upstream errors", () => {
	const message = "x".repeat(100_000);
	const handler = new ToolHandler();
	const context = ctx({ endpoint: "things/list" });

	for (const [data, prefix] of [
		[{ error: message }, "Error: "],
		[{ code: "INTERNAL_SERVER_ERROR", message }, "INTERNAL_SERVER_ERROR: "],
	] as const) {
		const text = handler.buildTextContent({ status: 500, data }, context);
		const [excerpt, note] = text.split("\n");
		expect(excerpt).toHaveLength(4000);
		expect(excerpt).toMatch(new RegExp(`^${prefix}x`));
		expect(note).toContain("[Truncated:");
	}
});

describe("ToolHandler RPC transport logging", () => {
	it("logs an upstream Work conflict and preserves its status and message", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const message = "Work is not startable: missing required capability";
		const context = ctx({ endpoint: "workItems/updateSpecification" }, () =>
			Response.json(
				{ json: { defined: false, code: "CONFLICT", status: 409, message } },
				{ status: 409 },
			),
		);
		context.toolId = "tedix__update_work_item_specification";
		const handler = new ToolHandler();
		const result = await handler.execute(
			{ id: "11111111-1111-4111-8111-111111111111" },
			context,
		);

		expect(result.status).toBe(409);
		expect(handler.buildTextContent(result, context)).toBe(
			`CONFLICT: ${message}`,
		);
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "handler.rpc_upstream_error",
				toolName: context.toolId,
				status: 409,
				outcome: "conflict",
			}),
		);
	});

	it("does not warn about a missing tedi policy for a runner session", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const result = await new ToolHandler().execute(
			{ id: "work_1" },
			{
				...ctx({ endpoint: "workItems/getReadiness" }),
				toolId: "tedix__get_work_item_readiness",
				appMetadata: { mcpConfig: {} },
				callerIdentity: {
					authType: "external_agent",
					organizationId: "org_1",
					externalAgentPrincipalId: "agent_1",
					externalAgentSessionId: "session_1",
					externalAgentClientRecordId: "client_1",
				},
			},
		);

		expect(result.status).toBe(200);
		expect(warn).not.toHaveBeenCalledWith(
			expect.objectContaining({
				event: "handler.tedi_identity_missing_policy",
			}),
		);
	});
});

describe("RPC authorization forwarding", () => {
	it("does not forward caller OAuth tokens for public source RPC tools", async () => {
		const apiFetch = vi.fn((_request: Request) => Response.json({ json: {} }));
		await new ToolHandler().execute(
			{ query: "widgets" },
			{
				...ctx(
					{
						endpoint: "content/search",
						staticParams: { appId: "source_app_1" },
						_sourceAppId: "source_app_1",
						_sourceAuthRequired: false,
						_sourceVisibility: "public",
					},
					apiFetch,
				),
				callerIdentity: {
					authType: "oauth",
					tediId: "tedi_1",
					organizationId: "org_1",
				},
				bearerToken: "user.jwt.token",
			},
		);

		const [request] = apiFetch.mock.calls[0]!;
		expect(request.headers.get("X-Service-Binding")).toBe("true");
		expect(request.headers.get("X-Forwarded-Authorization")).toBeNull();
		expect(request.headers.get("X-Tedix-Caller-Type")).toBeNull();
	});

	it("marks a person's terminal on usage reads only, never for an agent session", async () => {
		const marked = async (
			endpoint: string,
			caller: Partial<ToolExecutionContext["callerIdentity"]> = {},
		) => {
			const apiFetch = vi.fn((_request: Request) =>
				Response.json({ json: {} }),
			);
			await new ToolHandler().execute(
				{},
				{
					...ctx({ endpoint }, apiFetch),
					callerIdentity: {
						authType: "oauth",
						userId: "user_1",
						organizationId: "org_1",
						personTerminal: true,
						...caller,
					},
					bearerToken: "user.jwt.token",
				},
			);
			return apiFetch.mock.calls[0]![0].headers.get("X-Tedix-Person-Terminal");
		};
		expect(await marked("billing/getAgentUsage")).toBe("1");
		expect(await marked("workItems/getById")).toBeNull();
		for (const caller of [
			{ personTerminal: undefined },
			{ ownerHostSessionId: "session_1" },
		])
			expect(await marked("billing/getAgentUsage", caller)).toBeNull();
	});

	it("binds a matching verified tedi credential and ignores spoofed actor input", async () => {
		const apiFetch = vi.fn((_request: Request) => Response.json({ json: {} }));
		await new ToolHandler().execute(
			{ id: "work_1", tediId: "caller_supplied_tedi" },
			{
				...ctx(
					{
						endpoint: "workItems/getReadiness",
						allowExplicitTediId: false,
						includeTediIdParam: false,
						_aggregateTediId: "aggregate_owner_tedi",
						_aggregateTediOrgId: "org_1",
						_credentialDerivedTediActor: true,
					},
					apiFetch,
				),
				callerIdentity: {
					authType: "tedi",
					tediId: "aggregate_owner_tedi",
					organizationId: "org_1",
				},
			},
		);

		const [request] = apiFetch.mock.calls[0]!;
		expect(request.headers.get("X-Tedix-Tedi-Id")).toBe("aggregate_owner_tedi");
		const { json } = await request.json<{ json: Record<string, unknown> }>();
		expect(json).toMatchObject({ id: "work_1" });
		expect(json).not.toHaveProperty("tediId");
	});
});
