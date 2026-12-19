import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { MAX_MCP_RESPONSE_BYTES } from "@tedix/mcp-shared/bounded-mcp-response";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { ToolHandler } from "./handler";
import type { ToolExecutionContext } from "./handler-types";
import {
	type LegacyMcpTools,
	serveLegacyMcp,
} from "./legacy-mcp-server.test-helper";
import { resetUpstreamEraCache } from "./upstream-era-cache";
import {
	prepareUpstreamIdentityProbe,
	UpstreamIdentityProbeUnavailable,
} from "./upstream-identity-probe";
import { callUpstreamMcpTool } from "./upstream-mcp-client";

const UPSTREAM_URL = "https://upstream.example.com/mcp";
const AUTH_HEADER = "X-Upstream-Key";
const AUTH_VALUE = "k_1";
const REVIEWED_IDENTITY = {
	profile: {
		version: 1 as const,
		operation: "identity",
		selectors: [["account", "id"]],
	},
	binding: "reviewed-org-and-tool",
	secret: "test-only-secret",
};

beforeEach(() => resetUpstreamEraCache());
afterEach(() => vi.unstubAllGlobals());

function upstreamCtx(): ToolExecutionContext<ToolConfig> {
	return {
		appId: "app_1",
		app: {
			id: "app_1",
			slug: "external-app",
			name: "External App",
			organizationId: "org_1",
		} as ToolExecutionContext["app"],
		appCapabilities: {},
		env: {
			ENVIRONMENT: "test",
			API_SERVICE: {
				fetch: async () => Response.json({ json: { gateway: null } }),
			},
		} as unknown as CloudflareEnv,
		config: {
			transport: "mcp",
			mcpServerUrl: UPSTREAM_URL,
			mcpToolName: "echo",
			auth: { type: "header", header: AUTH_HEADER, value: AUTH_VALUE },
		} as unknown as ToolConfig,
		toolId: "echo",
		requestId: "req_1",
		callerIdentity: { authType: "oauth", organizationId: "org_1" },
	};
}

type RpcRequest = { method: string; id?: number; params?: { name: string } };

/** Run the real SDK client against a legacy endpoint, with optional tool replies. */
function serveUpstream({
	tools = {
		echo: ({ msg }) => ({
			content: [{ type: "text", text: JSON.stringify({ echoed: msg }) }],
		}),
	},
	replyToToolCall,
}: {
	tools?: LegacyMcpTools;
	replyToToolCall?: (
		rpc: RpcRequest,
		request: Request,
	) => Response | Promise<Response>;
} = {}) {
	const methods: string[] = [];
	vi.stubGlobal(
		"fetch",
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			expect(request.url).toBe(UPSTREAM_URL);
			expect(request.headers.get(AUTH_HEADER)).toBe(AUTH_VALUE);
			const rpc = await request.clone().json<RpcRequest>();
			methods.push(rpc.method);
			if (rpc.method === "tools/call" && replyToToolCall)
				return replyToToolCall(rpc, request);
			return serveLegacyMcp(
				request,
				{ name: "legacy", version: "1.0.0" },
				tools,
			);
		},
	);
	return methods;
}

function probeTarget(timeoutMs = 5000) {
	return {
		url: UPSTREAM_URL,
		fetcher: globalThis.fetch,
		headers: { [AUTH_HEADER]: AUTH_VALUE },
		modernOnly: false,
		signal: new AbortController().signal,
		timeoutMs,
	};
}

async function callEcho(msg: string) {
	return new ToolHandler().execute({ msg }, upstreamCtx());
}

describe("reviewed upstream identity probes", () => {
	it("probes before a write using the same authenticated transport and refuses changed identity", async () => {
		let account = "account-a";
		let writes = 0;
		serveUpstream({
			tools: {
				identity: () => ({
					content: [
						{
							type: "text",
							text: JSON.stringify({ account: { id: account } }),
						},
					],
				}),
				write: () => {
					writes++;
					return { content: [{ type: "text", text: "ok" }] };
				},
			},
		});
		const target = probeTarget();
		const expectedDigest = await prepareUpstreamIdentityProbe({
			...target,
			...REVIEWED_IDENTITY,
		});
		if (!expectedDigest) throw new Error("Expected a reviewed identity digest");
		const call = {
			...target,
			toolName: "write",
			args: {},
			identityProbe: {
				...REVIEWED_IDENTITY,
				expectedDigest,
				revalidate: async () => true,
			},
		};
		expect((await callUpstreamMcpTool(call)).ok).toBe(true);
		expect(writes).toBe(1);

		for (const override of [
			{ assertions: [{ path: ["account", "id"], value: "wrong-org" }] },
			{ revalidate: async () => false },
		]) {
			expect(
				await callUpstreamMcpTool({
					...call,
					identityProbe: { ...call.identityProbe, ...override },
				}),
			).toMatchObject({ ok: false, status: 403 });
			expect(writes).toBe(1);
		}
		account = "account-b";
		expect(await callUpstreamMcpTool(call)).toMatchObject({
			ok: false,
			status: 403,
		});
		expect(writes).toBe(1);
	});

	it.each([
		{ failure: "timeout", expectedStatus: 503 },
		{ failure: "network", expectedStatus: 503 },
		{ failure: 408, expectedStatus: 503 },
		{ failure: 429, expectedStatus: 503 },
		{ failure: 500, expectedStatus: 503 },
		{ failure: 403, expectedStatus: 403 },
		{ failure: "JSON-RPC rejection", expectedStatus: 403 },
	])(
		"returns $expectedStatus before dispatch when the identity probe gets $failure",
		async ({ failure, expectedStatus }) => {
			const toolCalls: (string | undefined)[] = [];
			serveUpstream({
				replyToToolCall: ({ id, params }) => {
					toolCalls.push(params?.name);
					if (typeof failure === "number")
						return new Response(null, { status: failure });
					if (failure === "timeout") return new Promise<Response>(() => {});
					if (failure === "network") throw new TypeError("fetch failed");
					return Response.json({
						jsonrpc: "2.0",
						id,
						error: { code: -32602, message: "Probe refused" },
					});
				},
			});

			const result = await callUpstreamMcpTool({
				...probeTarget(500),
				toolName: "echo",
				args: { msg: "must not run" },
				identityProbe: {
					...REVIEWED_IDENTITY,
					expectedDigest: "0".repeat(64),
					revalidate: async () => true,
				},
			});
			expect(result).toMatchObject({ ok: false, status: expectedStatus });
			expect(toolCalls).toEqual(["identity"]);
		},
	);

	it("reports a network failure as unavailable and a refused probe as a null digest", async () => {
		serveUpstream({
			replyToToolCall: () => {
				throw new TypeError("fetch failed");
			},
		});
		await expect(
			prepareUpstreamIdentityProbe({ ...probeTarget(), ...REVIEWED_IDENTITY }),
		).rejects.toBeInstanceOf(UpstreamIdentityProbeUnavailable);

		serveUpstream({
			replyToToolCall: () => new Response(null, { status: 403 }),
		});
		expect(
			await prepareUpstreamIdentityProbe({
				...probeTarget(),
				...REVIEWED_IDENTITY,
			}),
		).toBeNull();
	});
});

describe("MCP transport against real upstream servers", () => {
	it("includes the SDK message for an empty upstream HTTP error", async () => {
		serveUpstream({
			replyToToolCall: () => new Response(null, { status: 500 }),
		});

		expect(await callEcho("empty response")).toMatchObject({
			status: 500,
			data: {
				error: expect.stringMatching(/^Upstream MCP server returned 500: \S/),
			},
		});
	});

	it("does not follow a cross-origin redirect from the upstream tool endpoint", async () => {
		serveUpstream({
			replyToToolCall: (_, request) => {
				expect(request.redirect).toBe("manual");
				return Response.redirect("https://redirect.example.com/mcp", 307);
			},
		});

		expect(await callEcho("redirect")).toMatchObject({
			status: 307,
			data: { error: expect.stringContaining("not followed") },
		});
	});

	it.each([
		{ contentType: "text/event-stream", status: 200 },
		{ contentType: "application/json", status: 200 },
		{ contentType: "text/plain", status: 403 },
	])(
		"surfaces the response limit for $contentType HTTP $status",
		async ({ contentType, status }) => {
			const cancel = vi.fn();
			const methods = serveUpstream({
				replyToToolCall: () =>
					new Response(
						new ReadableStream({
							pull(controller) {
								controller.enqueue(new Uint8Array(MAX_MCP_RESPONSE_BYTES + 1));
							},
							cancel,
						}),
						{ status, headers: { "Content-Type": contentType } },
					),
			});

			expect(await callEcho("oversized")).toMatchObject({
				status: 502,
				data: { error: expect.stringContaining("Response too large") },
			});
			expect(cancel).toHaveBeenCalledOnce();
			expect(methods.filter((method) => method === "tools/call")).toHaveLength(
				1,
			);
		},
	);

	it("negotiates a 2025-era SDK v1 server once, then skips the probe", async () => {
		const methods = serveUpstream();

		expect(await callEcho("one")).toMatchObject({
			status: 200,
			data: { echoed: "one" },
		});
		expect(
			methods.filter((method) => method === "server/discover"),
		).toHaveLength(1);

		methods.length = 0;
		expect(await callEcho("two")).toMatchObject({
			status: 200,
			data: { echoed: "two" },
		});
		expect(methods).not.toContain("server/discover");
	});
});
