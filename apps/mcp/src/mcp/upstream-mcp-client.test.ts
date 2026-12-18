import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { MAX_MCP_RESPONSE_BYTES } from "@tedix/mcp-shared/bounded-mcp-response";
import { createMcpServer } from "@tedix/mcp-shared/server";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import * as z from "zod";
import { ToolHandler } from "./handler";
import type { ToolExecutionContext } from "./handler-types";
import { serveLegacyMcp } from "./legacy-mcp-server.test-helper";
import { resetUpstreamEraCache } from "./upstream-era-cache";
import {
	prepareUpstreamIdentityProbe,
	UpstreamIdentityProbeUnavailable,
} from "./upstream-identity-probe";
import { callUpstreamMcpTool } from "./upstream-mcp-client";

// End-to-end: ToolHandler's MCP transport against real in-process servers.
// The proxied URL is external (no service binding), so every hop goes through
// the global fetch the Worker uses in production.
const UPSTREAM_URL = "https://upstream.example.com/mcp";

type Exchange = { method: string; rpc: string | undefined; status: number };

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
			auth: { type: "header", header: "X-Upstream-Key", value: "k_1" },
		} as unknown as ToolConfig,
		toolId: "echo",
		requestId: "req_1",
		callerIdentity: { authType: "oauth", organizationId: "org_1" },
	};
}

/** Route the Worker's global fetch into one in-process MCP endpoint. */
function serveUpstream(handle: (request: Request) => Promise<Response>) {
	const exchanges: Exchange[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			expect(request.url).toBe(UPSTREAM_URL);
			expect(request.headers.get("X-Upstream-Key")).toBe("k_1");
			const rpc =
				request.method === "POST"
					? ((await request.clone().json()) as { method?: string }).method
					: undefined;
			let response: Response;
			try {
				response = await handle(request);
			} catch (error) {
				// A dropped connection: recorded as status 0, surfaced as fetch does.
				exchanges.push({ method: request.method, rpc, status: 0 });
				throw error;
			}
			exchanges.push({ method: request.method, rpc, status: response.status });
			return response;
		}),
	);
	return exchanges;
}

/** The v1 SDK's stateless web-standard wire behavior. */
function serveLegacyV1(request: Request): Promise<Response> {
	return serveLegacyMcp(
		request,
		{ name: "legacy", version: "1.0.0" },
		{
			echo: ({ msg }) => ({
				content: [{ type: "text", text: JSON.stringify({ echoed: msg }) }],
			}),
		},
	);
}

async function callEcho(msg: string) {
	return new ToolHandler().execute({ msg }, upstreamCtx());
}

describe("reviewed upstream identity probes", () => {
	beforeEach(() => resetUpstreamEraCache());
	afterEach(() => vi.unstubAllGlobals());
	it("probes before a write using the same authenticated transport and refuses changed identity", async () => {
		let account = "account-a";
		let writes = 0;
		serveUpstream((request) =>
			serveLegacyMcp(
				request,
				{ name: "sample", version: "1" },
				{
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
			),
		);
		const base = {
			url: UPSTREAM_URL,
			fetcher: globalThis.fetch,
			headers: { "X-Upstream-Key": "k_1" },
			modernOnly: false,
			signal: new AbortController().signal,
			timeoutMs: 5000,
		};
		const profile = {
			version: 1 as const,
			operation: "identity",
			selectors: [["account", "id"]],
		};
		const binding = "reviewed-org-and-tool";
		const secret = "test-only-secret";
		const expectedDigest = await prepareUpstreamIdentityProbe({
			...base,
			profile,
			binding,
			secret,
		});
		expect(expectedDigest).toMatch(/^[a-f0-9]{64}$/);
		const call = {
			...base,
			toolName: "write",
			args: {},
			identityProbe: {
				profile,
				binding,
				secret,
				expectedDigest: expectedDigest!,
				revalidate: async () => true,
			},
		};
		expect(
			await callUpstreamMcpTool({
				...call,
				identityProbe: {
					...call.identityProbe,
					assertions: [{ path: ["account", "id"], value: "wrong-org" }],
				},
			}),
		).toMatchObject({ ok: false, status: 403 });
		expect(writes).toBe(0);
		expect((await callUpstreamMcpTool(call)).ok).toBe(true);
		expect(writes).toBe(1);
		account = "account-a";
		call.identityProbe.revalidate = async () => false;
		expect(await callUpstreamMcpTool(call)).toMatchObject({
			ok: false,
			status: 403,
		});
		expect(writes).toBe(1);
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
			const toolCalls: string[] = [];
			serveUpstream(async (request) => {
				const rpc = await request.clone().json<{
					method: string;
					id: number;
					params?: { name: string };
				}>();
				if (rpc.method !== "tools/call") return serveLegacyV1(request);
				const name = rpc.params!.name;
				toolCalls.push(name);
				if (name !== "identity") return serveLegacyV1(request);
				if (typeof failure === "number")
					return new Response(null, { status: failure });
				if (failure === "timeout") return new Promise<Response>(() => {});
				if (failure === "network") throw new TypeError("fetch failed");
				return Response.json({
					jsonrpc: "2.0",
					id: rpc.id,
					error: { code: -32602, message: "Probe refused" },
				});
			});

			const result = await callUpstreamMcpTool({
				url: UPSTREAM_URL,
				fetcher: globalThis.fetch,
				headers: { "X-Upstream-Key": "k_1" },
				modernOnly: false,
				signal: new AbortController().signal,
				timeoutMs: 500,
				toolName: "echo",
				args: { msg: "must not run" },
				identityProbe: {
					profile: {
						version: 1,
						operation: "identity",
						selectors: [["account", "id"]],
					},
					binding: "reviewed-org-and-tool",
					secret: "test-only-secret",
					expectedDigest: "0".repeat(64),
					revalidate: async () => true,
				},
			});
			expect(result).toMatchObject({ ok: false, status: expectedStatus });
			expect(toolCalls).toEqual(["identity"]);
		},
	);

	it("reports a network failure as unavailable and a refused probe as a null digest", async () => {
		const input = {
			url: UPSTREAM_URL,
			fetcher: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
			headers: { "X-Upstream-Key": "k_1" },
			modernOnly: false,
			signal: new AbortController().signal,
			timeoutMs: 5000,
			profile: {
				version: 1 as const,
				operation: "identity",
				selectors: [["account", "id"]],
			},
			binding: "reviewed-org-and-tool",
			secret: "test-only-secret",
		};
		serveUpstream(async () => {
			throw new TypeError("fetch failed");
		});
		await expect(prepareUpstreamIdentityProbe(input)).rejects.toBeInstanceOf(
			UpstreamIdentityProbeUnavailable,
		);
		serveUpstream(async () => new Response("denied", { status: 403 }));
		expect(await prepareUpstreamIdentityProbe(input)).toBeNull();
	});
});

describe("MCP transport against real upstream servers", () => {
	beforeEach(() => resetUpstreamEraCache());
	afterEach(() => vi.unstubAllGlobals());

	it("includes the SDK message for an empty upstream HTTP error", async () => {
		serveUpstream(async (request) => {
			const { method } = (await request.clone().json()) as { method: string };
			if (method !== "tools/call") return serveLegacyV1(request);
			return new Response(null, { status: 500 });
		});

		expect(await callEcho("empty response")).toMatchObject({
			status: 500,
			data: {
				error: expect.stringMatching(/^Upstream MCP server returned 500: \S/),
			},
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
			const exchanges = serveUpstream(async (request) => {
				const { method } = (await request.clone().json()) as { method: string };
				if (method !== "tools/call") return serveLegacyV1(request);
				return new Response(
					new ReadableStream({
						pull(controller) {
							controller.enqueue(new Uint8Array(MAX_MCP_RESPONSE_BYTES + 1));
						},
						cancel,
					}),
					{ status, headers: { "Content-Type": contentType } },
				);
			});

			expect(await callEcho("oversized")).toMatchObject({
				status: 502,
				data: { error: expect.stringContaining("Response too large") },
			});
			expect(cancel).toHaveBeenCalledOnce();
			expect(exchanges.filter(({ rpc }) => rpc === "tools/call")).toHaveLength(
				1,
			);
		},
	);

	it("negotiates a 2025-era SDK v1 server once, then skips the probe", async () => {
		// The shape of every released 2025-era upstream (Emdash included).
		const exchanges = serveUpstream(serveLegacyV1);

		expect(await callEcho("one")).toMatchObject({
			status: 200,
			data: { echoed: "one" },
		});
		// The v1 transport rejects the 2026 probe with HTTP 400 "Unsupported
		// protocol version": a legacy signal, not a failure.
		expect(exchanges).toEqual([
			{ method: "POST", rpc: "server/discover", status: 400 },
			{ method: "POST", rpc: "initialize", status: 200 },
			{ method: "POST", rpc: "notifications/initialized", status: 202 },
			{ method: "POST", rpc: "tools/call", status: 200 },
		]);

		exchanges.length = 0;
		expect(await callEcho("two")).toMatchObject({
			status: 200,
			data: { echoed: "two" },
		});
		expect(exchanges).toEqual([
			{ method: "POST", rpc: "initialize", status: 200 },
			{ method: "POST", rpc: "notifications/initialized", status: 202 },
			{ method: "POST", rpc: "tools/call", status: 200 },
		]);
	});
});
