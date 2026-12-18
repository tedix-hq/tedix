import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { skillsContract } from "@tedix/api-contract/contracts/cognitive-skills";
import { ListAgentSessionRequestsInputSchema } from "@tedix/api-contract/schemas/agent-session-requests";
import { CreateTediEventTriggerSchema } from "@tedix/api-contract/schemas/provider-events";
import { ListWorkItemsInputSchema } from "@tedix/api-contract/schemas/work-item-list-input";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { buildAggregateTediTools } from "./aggregate-tedis";
import { buildHomeSurfaceTools } from "./home-surface-tools";
import { ToolHandler } from "./handler";
import type { ToolExecutionContext } from "./handler-types";
import { resolveInternalTransportTimeout } from "./handler-transport-timeouts";

const originalFetch = globalThis.fetch;

function ctx(
	config: Record<string, unknown>,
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
			API_SERVICE: {
				fetch: async (request: Request) =>
					globalThis.fetch(request.url, {
						method: request.method,
						headers: request.headers,
						body: await request.text(),
					}),
			},
		} as unknown as CloudflareEnv,
		config: config as unknown as ToolConfig,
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

function headersFromFetch(
	input: string | URL | Request,
	init?: RequestInit,
): Headers {
	return input instanceof Request ? input.headers : new Headers(init?.headers);
}

it.each([
	{ schemaName: "missing", schema: undefined },
	{
		schemaName: "stale",
		schema: { type: "object", additionalProperties: true },
	},
])(
	"sends only strict Work list filters with a $schemaName tool schema",
	async ({ schema }) => {
		const filters = {
			projectId: "e6b2feb1-18fa-4014-88a9-d031859e5b2c",
			disposition: "accepted",
			includeReadiness: false,
			limit: 5,
			offset: 0,
		};
		const context = ctx({
			transport: "rpc",
			endpoint: "workItems/list",
			injectOrganizationId: true,
			staticParams: { userId: "unused" },
		});
		context.toolId = "tedix__list_work_items";
		context.toolInputSchema = schema;
		const fetchWork = vi.fn(async (request: Request) => {
			expect(new URL(request.url).pathname).toBe("/rpc/workItems/list");
			expect(request.headers.get("X-Tedix-Org-Id")).toBe("org_1");
			const { json } = await request.json<{ json: unknown }>();
			expect(json).toEqual(filters);
			expect(ListWorkItemsInputSchema.safeParse(json).success).toBe(true);
			return Response.json({ json: { data: [] } });
		});
		context.env.API_SERVICE = { fetch: fetchWork } as unknown as Fetcher;

		const result = await new ToolHandler().execute(
			{ ...filters, status: "pending" },
			context,
		);

		expect(fetchWork).toHaveBeenCalledOnce();
		expect(result).toMatchObject({ status: 200, data: { data: [] } });
	},
);

it("sends only strict API input when listing agent session requests without a tool schema", async () => {
	const filters = { harness: "codex", limit: 3, order: "newest" };
	const context = ctx({
		transport: "rpc",
		endpoint: "workAgentSessions/listRequests",
		injectOrganizationId: true,
		staticParams: { userId: "unused" },
	});
	context.toolId = "tedix_unified_tedix__list_agent_session_requests";
	const fetchRequests = vi.fn(async (_request: Request) =>
		Response.json({ json: { data: [] } }),
	);
	context.env.API_SERVICE = { fetch: fetchRequests } as unknown as Fetcher;

	const result = await new ToolHandler().execute(
		{ ...filters, workItemId: "unused" },
		context,
	);
	expect(fetchRequests).toHaveBeenCalledOnce();
	const [request] = fetchRequests.mock.calls[0]!;
	expect(new URL(request.url).pathname).toBe(
		"/rpc/workAgentSessions/listRequests",
	);
	expect(request.headers.get("X-Tedix-Org-Id")).toBe("org_1");
	const { json } = await request.json<{ json: unknown }>();
	expect(ListAgentSessionRequestsInputSchema.parse(json)).toEqual(filters);
	expect(result).toMatchObject({ status: 200, data: { data: [] } });
});

it("preserves the API page of paused tedis and its pagination", async () => {
	const input = { status: "paused", limit: 1, offset: 1 };
	const page = {
		data: [{ id: "paused_tedi", status: "paused" }],
		pagination: { limit: 1, offset: 1, total: 3, hasMore: true },
	};
	const context = ctx({ transport: "rpc", endpoint: "tedis/list" });
	context.toolId = "list_tedis";
	context.env.API_SERVICE = {
		fetch: async (request: Request) => {
			expect(new URL(request.url).pathname).toBe("/rpc/tedis/list");
			expect(await request.json()).toMatchObject({ json: input });
			return Response.json({ json: page });
		},
	} as unknown as Fetcher;

	expect(await new ToolHandler().execute(input, context)).toMatchObject({
		status: 200,
		data: page,
	});
});

it("resolves the exact tedi slug beyond the first 50 tedis", async () => {
	const slug = "z-target";
	const target = { id: "target_tedi", slug };
	const roster = [
		...Array.from({ length: 50 }, (_, index) => ({
			id: `tedi_${index}`,
			slug: `a-${String(index).padStart(2, "0")}`,
		})),
		{ id: "similar_tedi", slug: `b-${slug}` },
		target,
	];
	const listTedis = vi.fn(
		({ search, limit = 50 }: { search?: string; limit?: number }) => {
			const matches = search
				? roster.filter((tedi) => tedi.slug.includes(search))
				: roster;
			return { data: matches.slice(0, limit) };
		},
	);
	const context = ctx({
		transport: "rpc",
		endpoint: "examples/read",
		allowExplicitTediId: true,
	});
	context.env.API_SERVICE = {
		fetch: async (request: Request) => {
			const { json } = await request.json<{ json: Record<string, unknown> }>();
			if (new URL(request.url).pathname === "/rpc/tedis/list") {
				return Response.json({ json: listTedis(json) });
			}
			return Response.json({ json });
		},
	} as unknown as Fetcher;

	const result = await new ToolHandler().execute({ slug }, context);
	expect(result).toMatchObject({ status: 200, data: { tediId: target.id } });
	expect(result.data).not.toHaveProperty("slug");
	expect(listTedis).toHaveBeenCalledExactlyOnceWith({
		search: slug,
		limit: 100,
	});
});

it("resolves a tedi slug in the served app organization for a human OAuth caller", async () => {
	const organizationId = "e6b2feb1-18fa-4014-88a9-d031859e5b2c";
	const target = { id: "target_tedi", slug: "target" };
	const context = ctx({
		transport: "rpc",
		endpoint: "examples/read",
		allowExplicitTediId: true,
	});
	context.app = { ...context.app!, organizationId };
	context.callerIdentity = {
		authType: "oauth",
		userId: "user_1",
		organizationId: "org_1",
	};
	context.env.API_SERVICE = {
		fetch: async (request: Request) => {
			if (new URL(request.url).pathname === "/rpc/tedis/list") {
				const data =
					request.headers.get("X-Tedix-Org-Id") === organizationId
						? [target]
						: [];
				return Response.json({ json: { data } });
			}
			return Response.json(await request.json());
		},
	} as unknown as Fetcher;

	expect(
		await new ToolHandler().execute({ slug: target.slug }, context),
	).toMatchObject({ status: 200, data: { tediId: target.id } });
});

it("keeps Work event reads without a valid id off the API binding", async () => {
	const id = "e6b2feb1-18fa-4014-88a9-d031859e5b2c";
	const input = { id, limit: 2, afterSequence: 0 };
	const apiFetch = vi.fn(async (request: Request) => {
		expect(await request.json()).toMatchObject({ json: input });
		return Response.json({ json: { events: [], nextSequence: null } });
	});
	const context = ctx({ transport: "rpc", endpoint: "workItems/listEvents" });
	context.env.API_SERVICE = { fetch: apiFetch } as unknown as Fetcher;
	const handler = new ToolHandler();

	for (const args of [{ limit: 2 }, { id: id.slice(0, 8), limit: 2 }]) {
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

	expect((await handler.execute(input, context)).status).toBe(200);
	expect(apiFetch).toHaveBeenCalledOnce();
});

it("uses the selected organization for member lists and keeps invalid targets off the API binding", async () => {
	const selectedId = "e6b2feb1-18fa-4014-88a9-d031859e5b2c";
	const explicitId = "cab2218c-654c-47dc-b404-d20538f39b95";
	const context = ctx({
		transport: "rpc",
		endpoint: "members/listMembers",
		injectOrganizationId: true,
	});
	context.toolId = "list_members";
	context.callerIdentity = {
		authType: "oauth",
		userId: "user_1",
		organizationId: selectedId,
		scopes: ["platform:admin"],
	};
	const apiFetch = vi.fn(async (request: Request) => ({
		target: request.headers.get("X-Tedix-Org-Id"),
		body: await request.json(),
	}));
	context.env.API_SERVICE = {
		fetch: async (request: Request) =>
			Response.json({ json: await apiFetch(request) }),
	} as unknown as Fetcher;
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
	function withApi(endpoint: string, apiFetch: ReturnType<typeof vi.fn>) {
		const context = ctx({ transport: "rpc", endpoint });
		context.env.API_SERVICE = { fetch: apiFetch } as unknown as Fetcher;
		return context;
	}

	it("retries heartbeat_work_attempt once after the binding fetch throws", async () => {
		const apiFetch = vi
			.fn()
			.mockRejectedValueOnce(new TypeError("network lost"))
			.mockResolvedValue(Response.json({ json: { ok: true } }));
		const result = await new ToolHandler().execute(
			{ id: "work_1" },
			withApi("workItems/heartbeatAttempt", apiFetch),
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
			withApi("workItems/heartbeatAttempt", apiFetch),
		);
		expect(result.status).toBe(400);
		expect(apiFetch).toHaveBeenCalledOnce();
	});

	it("keeps one call for other endpoints", async () => {
		const apiFetch = vi.fn().mockRejectedValue(new TypeError("network lost"));
		await new ToolHandler()
			.execute(
				{ id: "e6b2feb1-18fa-4014-88a9-d031859e5b2c" },
				withApi("workItems/listEvents", apiFetch),
			)
			.catch(() => undefined);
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
		const context = {
			...ctx({ transport: "rpc", endpoint: "examples/read" }),
			env: {
				ENVIRONMENT: "test",
				API_URL: "https://api.example.test",
				API_SERVICE: { fetch: apiFetch },
			} as unknown as CloudflareEnv,
			expectedNativePolicyRevalidate: verify,
		};
		const handler = new ToolHandler();
		expect((await handler.execute({ id: "one" }, context)).status).toBe(403);
		expect(apiFetch).not.toHaveBeenCalled();
		expect((await handler.execute({ id: "one" }, context)).status).toBe(200);
		expect(apiFetch).toHaveBeenCalledOnce();
		expect((await handler.execute({ id: "one" }, context)).status).toBe(403);
		expect(apiFetch).toHaveBeenCalledOnce();
	});
});

describe("approved Home write scopes", () => {
	async function delegatedScopes(
		endpoint: string,
		caller: Partial<ToolExecutionContext["callerIdentity"]>,
	) {
		const apiFetch = vi.fn(async () => Response.json({ json: { ok: true } }));
		await new ToolHandler().execute(
			{ kind: "document", title: "Welcome" },
			{
				...ctx({ transport: "rpc", endpoint }),
				toolId: "tedix__create_os_output",
				env: {
					ENVIRONMENT: "test",
					API_URL: "https://api.example.test",
					API_SERVICE: { fetch: apiFetch },
				} as unknown as CloudflareEnv,
				callerIdentity: {
					authType: "service",
					kernel: true,
					userId: "owner-sub",
					organizationId: "org_1",
					...caller,
				} as ToolExecutionContext["callerIdentity"],
			},
		);
		const call = apiFetch.mock.calls[0] as unknown as Parameters<typeof fetch>;
		return (
			headersFromFetch(...call)
				.get("X-Tedix-Tedi-Scopes")
				?.split(" ")
				.sort() ?? []
		);
	}

	it("never delegates a write scope for an approved read tool", async () => {
		const scopes = await delegatedScopes("osWorkspaces/outputs/get", {
			homeApprovedCall: true,
		});
		expect(scopes).not.toContain("apps:write");
		expect(scopes).toContain("apps:read");
	});
});

describe("Home read view", () => {
	const run = {
		id: "run_1",
		status: "completed",
		metadata: { source: "chat", secretRuntimeBlob: "x".repeat(50) },
	};

	async function readRun(toolId: string, input: Record<string, unknown>) {
		const tool = buildHomeSurfaceTools().find(
			(entry) => entry.toolId === toolId,
		)!;
		const apiFetch = vi.fn(async (request: Request) => {
			const body = (await request.json()) as { json: Record<string, unknown> };
			expect(body.json.runId).toBe("run_1");
			expect(body.json).not.toHaveProperty("view");
			return Response.json({ json: { run } });
		});
		const context = {
			...ctx(tool.config as Record<string, unknown>),
			toolId,
			env: {
				ENVIRONMENT: "test",
				API_URL: "https://api.example.test",
				API_SERVICE: { fetch: apiFetch },
			} as unknown as CloudflareEnv,
		};
		const result = await new ToolHandler().execute(input, context);
		expect(apiFetch).toHaveBeenCalledOnce();
		return result.data as { run: { metadata: Record<string, unknown> } };
	}

	it("returns the compact fields only when view is compact", async () => {
		const full = await readRun("home__read_home_run", { runId: "run_1" });
		expect(full.run.metadata.secretRuntimeBlob).toBeDefined();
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
	const context = ctx({ transport: "rpc", endpoint: "things/list" });

	for (const [data, prefix] of [
		[{ error: message }, "Error: "],
		[{ code: "INTERNAL_SERVER_ERROR", message }, "INTERNAL_SERVER_ERROR: "],
	] as const) {
		const text = handler.buildTextContent({ status: 500, data }, context);
		const noteStart = text.indexOf("\n[Truncated:");
		expect(noteStart).toBe(4000);
		expect(text.slice(0, noteStart)).toBe(
			prefix + message.slice(0, 4000 - prefix.length),
		);
		expect(text.slice(noteStart)).toMatch(
			/^\n\[Truncated: showing first 4,000 of [\d,]+ chars\. [^\n]+\]$/,
		);
	}
});

describe("ToolHandler RPC transport logging", () => {
	afterEach(() => {
		globalThis.fetch = originalFetch;
		vi.restoreAllMocks();
	});

	it.each([
		{
			status: 409,
			code: "CONFLICT",
			message: "Work is not startable: missing required capability",
			outcome: "conflict",
		},
		{
			status: 400,
			code: "BAD_REQUEST",
			message: "Input validation failed: doneLooksLike: expected string",
			outcome: "invalid",
		},
	])(
		"logs Work specification HTTP $status as $outcome and preserves the message",
		async ({ status, code, message, outcome }) => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			globalThis.fetch = vi.fn(async () =>
				Response.json(
					{ json: { defined: false, code, status, message } },
					{ status },
				),
			);
			const context = {
				...ctx({ transport: "rpc", endpoint: "workItems/updateSpecification" }),
				toolId: "tedix__update_work_item_specification",
			};
			const handler = new ToolHandler();
			const result = await handler.execute(
				{ id: "11111111-1111-4111-8111-111111111111" },
				context,
			);

			expect(result.status).toBe(status);
			expect(handler.buildTextContent(result, context)).toBe(
				`${code}: ${message}`,
			);
			expect(warn).toHaveBeenCalledWith(
				expect.objectContaining({
					event: "handler.rpc_upstream_error",
					toolName: context.toolId,
					status,
					outcome,
				}),
			);
		},
	);

	it("does not warn about a missing tedi policy for a runner session", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		globalThis.fetch = vi.fn(async () =>
			Response.json({ json: { readiness: "ready" } }),
		);

		const result = await new ToolHandler().execute(
			{ id: "work_1" },
			{
				...ctx({ transport: "rpc", endpoint: "workItems/getReadiness" }),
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

	it("does not forward caller OAuth tokens for public source RPC tools", async () => {
		const apiFetch = vi.fn(
			async (input: string | URL | Request, init?: RequestInit) => {
				const headers = headersFromFetch(input, init);
				expect(headers.get("X-Service-Binding")).toBe("true");
				expect(headers.get("X-Forwarded-Authorization")).toBeNull();
				expect(headers.get("X-Tedix-Caller-Type")).toBeNull();
				return Response.json({ json: { ok: true } });
			},
		);

		const result = await new ToolHandler().execute(
			{ query: "widgets" },
			{
				...ctx({
					transport: "rpc",
					endpoint: "content/search",
					staticParams: { appId: "source_app_1" },
					_sourceAppId: "source_app_1",
					_sourceAuthRequired: false,
					_sourceVisibility: "public",
				}),
				env: {
					ENVIRONMENT: "test",
					API_URL: "https://api.example.test",
					API_SERVICE: { fetch: apiFetch },
				} as unknown as CloudflareEnv,
				callerIdentity: {
					authType: "oauth",
					tediId: "tedi_1",
					organizationId: "org_1",
				},
				bearerToken: "user.jwt.token",
			},
		);

		expect(result).toMatchObject({ status: 200, data: { ok: true } });
		expect(apiFetch).toHaveBeenCalledOnce();
	});

	it("binds a matching verified tedi credential and ignores spoofed actor input", async () => {
		const apiFetch = vi.fn(
			async (input: string | URL | Request, init?: RequestInit) => {
				const request =
					input instanceof Request ? input : new Request(input, init);
				const body = await request
					.clone()
					.json<{ json?: Record<string, unknown> }>();
				expect(request.headers.get("X-Tedix-Tedi-Id")).toBe(
					"aggregate_owner_tedi",
				);
				expect(body.json).toMatchObject({ id: "work_1" });
				expect(body.json).not.toHaveProperty("tediId");
				return Response.json({ json: { readiness: "ready" } });
			},
		);

		const result = await new ToolHandler().execute(
			{ id: "work_1", tediId: "caller_supplied_tedi" },
			{
				...ctx({
					transport: "rpc",
					endpoint: "workItems/getReadiness",
					allowExplicitTediId: false,
					includeTediIdParam: false,
					_aggregateTediId: "aggregate_owner_tedi",
					_aggregateTediOrgId: "org_1",
					_credentialDerivedTediActor: true,
				}),
				env: {
					ENVIRONMENT: "test",
					API_URL: "https://api.example.test",
					API_SERVICE: { fetch: apiFetch },
				} as unknown as CloudflareEnv,
				callerIdentity: {
					authType: "tedi",
					tediId: "aggregate_owner_tedi",
					organizationId: "org_1",
				},
			},
		);

		expect(result).toMatchObject({
			status: 200,
			data: { readiness: "ready" },
		});
	});
});
