import {
	WORKSPACE_VIEWER_HEADER,
	WORKSPACE_VIEWER_META_KEY,
} from "@tedix/auth/workspace-viewer-token";
import { credentialDelegationHeaders } from "./credential-identity";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ToolHandler } from "./handler";
import type { ToolExecutionContext } from "./handler-types";
import { resetUpstreamEraCache } from "./upstream-era-cache";

// The dual-era upstream client negotiates protocol once per origin and caches
// it on the module. Clear the cache so each test negotiates independently.
beforeEach(() => {
	resetUpstreamEraCache();
});

/**
 * Method-aware upstream mock. Routes by JSON-RPC method so it works for both
 * the modern (server/discover → tools/call) and legacy (initialize → tools/call)
 * flows; server/discover advertises the modern revision.
 */
function methodAwareFetch(result: Record<string, unknown>) {
	return vi.fn(async (_url: unknown, init: RequestInit) => {
		const body = JSON.parse(String(init.body)) as {
			id: unknown;
			method: string;
		};
		if (body.method === "server/discover") {
			return Response.json({
				jsonrpc: "2.0",
				id: body.id,
				result: {
					resultType: "complete",
					supportedVersions: ["2026-07-28", "2025-11-25"],
					capabilities: { tools: {} },
				},
			});
		}
		if (body.method === "initialize") {
			return Response.json(
				{
					jsonrpc: "2.0",
					id: body.id,
					result: {
						protocolVersion: "2025-11-25",
						capabilities: {},
						serverInfo: { name: "legacy-test", version: "1.0.0" },
					},
				},
				{ headers: { "mcp-session-id": "session_1" } },
			);
		}
		if (body.method === "notifications/initialized") {
			return new Response(null, { status: 202 });
		}
		// A 2026-07-28 server MUST tag every result with its resultType.
		const modern =
			new Headers(init.headers).get("MCP-Protocol-Version") === "2026-07-28";
		return Response.json({
			jsonrpc: "2.0",
			id: body.id,
			result: modern ? { resultType: "complete", ...result } : result,
		});
	});
}

function mcpCtx(
	config: Record<string, unknown>,
): ToolExecutionContext<ToolConfig> {
	const apiFetch = vi.fn(async () =>
		Response.json({
			json: { headers: { Authorization: "Bearer should-not-load" } },
		}),
	);
	const tediFetch = methodAwareFetch({
		content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
	});

	return {
		appId: "app_1",
		app: {
			id: "app_1",
			slug: "tedix-unified",
			name: "Tedix Unified",
			organizationId: "org_1",
		} as ToolExecutionContext["app"],
		appCapabilities: {},
		env: {
			ENVIRONMENT: "test",
			API_SERVICE: { fetch: apiFetch },
			TEDI_SERVICE: { fetch: tediFetch },
		} as unknown as CloudflareEnv,
		config: config as unknown as ToolConfig,
		toolId: "cto__run_tedi_turn",
		requestId: "req_1",
		traceId: "trace_1",
		executionId: "exec_1",
		callerIdentity: {
			authType: "oauth",
			tediId: "caller_tedi_1",
			organizationId: "org_1",
		},
	};
}

describe("ToolHandler MCP transport", () => {
	it("selects named accounts per call, keeps the default, and refuses a mismatched credential", async () => {
		const primary = "11111111-1111-4111-8111-111111111111";
		const secondary = "22222222-2222-4222-8222-222222222222";
		const unavailable = "33333333-3333-4333-8333-333333333333";
		const apiFetch = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const request =
					input instanceof Request ? input : new Request(input, init);
				if (new URL(request.url).pathname.endsWith("/resolveToolGateway"))
					return Response.json({ json: null });
				const { json } = (await request.json()) as {
					json: Record<string, unknown>;
				};
				const id = json.connectionInstanceId;
				if (json.tediId) {
					expect(request.headers.get(WORKSPACE_VIEWER_HEADER)).toBe("signed");
					expect(id).toBe(secondary);
					expect(json.scope).toBe("user");
				} else {
					expect(json).toMatchObject({
						providerId: "google-gmail",
						organizationId: "org_1",
						userId: "alice",
						scope: "user",
						delegatedToolUse: { arguments: { query: "in:inbox" } },
					});
					expect(json.requireExactAccount).toBe(
						id === primary ? undefined : true,
					);
				}
				return Response.json({
					json: {
						accessToken: id === secondary ? "secondary-token" : "primary-token",
						selectedCredential: {
							organizationId: "org_1",
							providerId: "google-gmail",
							userId: "alice",
							scope: "user",
							connectionInstanceId: id === unavailable ? primary : id,
						},
					},
				});
			},
		);
		const context = () => {
			const ctx = mcpCtx({
				transport: "mcp",
				mcpServerUrl: "https://gmailmcp.googleapis.com/mcp/v1",
				mcpToolName: "search_threads",
				_aggregateConnectionInstanceId: primary,
				_aggregateAccountSelectable: true,
				auth: {
					type: "connection",
					connectionId: "google-gmail",
					credentialScope: "user",
				},
			});
			ctx.callerIdentity = {
				authType: "oauth",
				userId: "alice",
				organizationId: "org_1",
			};
			ctx.env = {
				...ctx.env,
				API_SERVICE: { fetch: apiFetch },
			} as unknown as CloudflareEnv;
			return ctx;
		};
		const upstream = methodAwareFetch({
			content: [{ type: "text", text: "ok" }],
		});
		vi.stubGlobal("fetch", upstream);
		try {
			const handler = new ToolHandler();
			const query = { query: "in:inbox" };
			expect(
				await handler.execute(
					{ ...query, _tedixAccount: secondary },
					context(),
				),
			).toMatchObject({
				status: 200,
				credentialReceipt: { connectionInstanceId: secondary },
			});
			expect(await handler.execute(query, context())).toMatchObject({
				status: 200,
				credentialReceipt: { connectionInstanceId: primary },
			});
			const chat = context();
			chat.callerIdentity = {
				authType: "tedi",
				tediId: "cto",
				organizationId: "org_1",
			};
			const selected = { ...query, _tedixAccount: secondary };
			expect(await handler.execute(selected, chat)).toMatchObject({
				status: 403,
			});
			chat.requestMeta = { [WORKSPACE_VIEWER_META_KEY]: "signed" };
			expect(await handler.execute(selected, chat)).toMatchObject({
				status: 200,
				credentialReceipt: { connectionInstanceId: secondary },
			});
			const calls = upstream.mock.calls.length;
			chat.config.auth!.credentialScope = "tenant";
			expect(await handler.execute(selected, chat)).toMatchObject({
				status: 403,
			});
			expect(
				await handler.execute(
					{ ...query, _tedixAccount: unavailable },
					context(),
				),
			).toMatchObject({ status: 403 });
			const pinned = context();
			pinned.config.auth!.connectionInstanceId = primary;
			expect(
				await handler.execute({ ...query, _tedixAccount: secondary }, pinned),
			).toMatchObject({ status: 403 });
			expect(upstream).toHaveBeenCalledTimes(calls);
			const toolCalls = upstream.mock.calls
				.map(([, request]) => ({
					body: JSON.parse(String(request.body)),
					token: new Headers(request.headers).get("authorization"),
				}))
				.filter(({ body }) => body.method === "tools/call");
			expect(
				toolCalls.map(({ body, token }) => ({
					args: body.params.arguments,
					token,
				})),
			).toEqual([
				{ args: query, token: "Bearer secondary-token" },
				{ args: query, token: "Bearer primary-token" },
				{ args: query, token: "Bearer secondary-token" },
			]);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("does not forward internal lineage metadata to external MCP servers", async () => {
		const upstream = methodAwareFetch({
			content: [{ type: "text", text: "ok" }],
		});
		vi.stubGlobal("fetch", upstream);
		try {
			const ctx = {
				...mcpCtx({
					transport: "mcp",
					mcpServerUrl: "https://example.com/mcp",
					mcpToolName: "read",
				}),
				requestMeta: {
					"io.tedix/kernelRunId": "private-run",
					"io.tedix/workItemId": "private-work",
					"io.tedix/traceBundleId": "private-trace",
				},
			};
			await new ToolHandler().execute({ path: "a" }, ctx);
			const calls = upstream.mock.calls.map(([, init]) =>
				JSON.parse(String(init.body)),
			);
			const call = calls.find((item) => item.method === "tools/call");
			expect(call).toBeDefined();
			expect(call.params._meta).not.toHaveProperty("io.tedix/kernelRunId");
			expect(call.params._meta).not.toHaveProperty("io.tedix/workItemId");
			expect(call.params._meta).not.toHaveProperty("io.tedix/traceBundleId");
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

it("sends a chat sender's proof only with a tedi's credential lookup", () => {
	const ctx = {
		...mcpCtx({ transport: "mcp", mcpServerUrl: "https://example.com/mcp" }),
		requestMeta: { [WORKSPACE_VIEWER_META_KEY]: "signed" },
	};
	const proof = (tediId?: string) =>
		credentialDelegationHeaders({
			...ctx,
			callerIdentity: { authType: "tedi", tediId, scopes: [] },
		} as never)[WORKSPACE_VIEWER_HEADER];
	expect(proof("tedi-1")).toBe("signed");
	expect(proof()).toBeUndefined();
});

describe("caller trust on the tedi inject hop", () => {
	function injectCtx(callerIdentity: ToolExecutionContext["callerIdentity"]) {
		const ctx = mcpCtx({
			transport: "mcp",
			mcpServerUrl: "https://cto.tedi.tedix.dev/mcp",
			mcpToolName: "run_tedi_turn",
			_aggregateTediId: "cto_tedi_1",
			_aggregateTediOrgId: "org_1",
		});
		ctx.callerIdentity = callerIdentity;
		const injectFetch = vi.fn(async () =>
			Response.json({ accepted: true }, { status: 202 }),
		);
		ctx.env.TEDI_SERVICE = { fetch: injectFetch } as unknown as Fetcher;
		return { ctx, injectFetch };
	}
	it("refuses a cross-org caller with 403 before reaching the runtime", async () => {
		const { ctx, injectFetch } = injectCtx({
			authType: "oauth",
			userId: "user_1",
			organizationId: "org_2",
		});
		const result = await new ToolHandler().execute({ text: "hello" }, ctx);
		expect(result.status).toBe(403);
		expect(result.data).toMatchObject({
			error: expect.stringContaining("another organization"),
		});
		expect(injectFetch).not.toHaveBeenCalled();
	});
});
