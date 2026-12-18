import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { McpClientManager } from "../src/client-manager";
import { discoveryDigest } from "../src/discovery-cache";
import type { McpServerConfig } from "../src/types";

const CONFIG: McpServerConfig = { url: "https://srv.example/mcp" };

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function discoverBody(versions: string[]) {
	return {
		jsonrpc: "2.0",
		id: "d",
		result: { resultType: "complete", supportedVersions: versions },
	};
}

function toolsCallBody() {
	return {
		jsonrpc: "2.0",
		id: "c",
		result: { content: [{ type: "text", text: "ok" }] },
	};
}

type FetchCall = {
	url: string;
	headers: Record<string, string>;
	body: unknown;
};

function installFetch(versions: string[]): FetchCall[] {
	const calls: FetchCall[] = [];
	const fetchMock = vi.fn(async (_url: unknown, init: RequestInit) => {
		const body = JSON.parse(String(init.body)) as { method: string };
		calls.push({
			url: String(_url),
			headers: { ...(init.headers as Record<string, string>) },
			body: JSON.parse(String(init.body)),
		});
		if (body.method === "server/discover")
			return jsonResponse(discoverBody(versions));
		return jsonResponse(toolsCallBody());
	});
	vi.stubGlobal("fetch", fetchMock);
	return calls;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it("omits undefined object properties from the discovery digest", async () => {
	const digest = await discoveryDigest({ a: 1 });
	expect(await discoveryDigest({ a: 1, b: undefined })).toBe(digest);
	expect(await discoveryDigest({ a: 1, b: null })).not.toBe(digest);
});

describe("mcp-client-core — 2026-07-28 stateless emission", () => {
	it("keys discovery verdicts by URL and resolved header identity", async () => {
		let token = "legacy-token";
		const calls: FetchCall[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: unknown, init: RequestInit) => {
				const body = JSON.parse(String(init.body)) as { method: string };
				const headers = { ...(init.headers as Record<string, string>) };
				calls.push({ url: String(_url), headers, body });
				if (body.method === "server/discover") {
					return jsonResponse(
						discoverBody(
							headers.Authorization === "Bearer modern-token"
								? ["2026-07-28"]
								: ["2025-11-25"],
						),
					);
				}
				return jsonResponse(toolsCallBody());
			}),
		);
		const config: McpServerConfig = {
			...CONFIG,
			headerFactory: async () => ({ Authorization: `Bearer ${token}` }),
		};
		const manager = new McpClientManager();
		const rawPost = (
			manager as unknown as {
				rawMcpPost: (
					config: McpServerConfig,
					method: string,
					params?: Record<string, unknown>,
				) => Promise<unknown>;
			}
		).rawMcpPost.bind(manager);

		await expect(
			rawPost(config, "tools/call", { name: "legacy" }),
		).rejects.toThrow("server/discover must advertise 2026-07-28");
		token = "modern-token";
		await rawPost(config, "tools/call", { name: "modern" });

		expect(
			calls.filter((call) => call.body.method === "server/discover"),
		).toHaveLength(2);
		const toolCalls = calls.filter((call) => call.body.method === "tools/call");
		expect(toolCalls).toHaveLength(1);
		expect(toolCalls[0]?.headers["MCP-Protocol-Version"]).toBe("2026-07-28");
	});

	it("declares the modern version + binding headers when discover advertises it", async () => {
		const calls = installFetch(["2026-07-28", "2025-11-25"]);
		const manager = new McpClientManager();
		await (
			manager as unknown as {
				rawMcpPost: (
					c: McpServerConfig,
					m: string,
					p?: Record<string, unknown>,
				) => Promise<unknown>;
			}
		).rawMcpPost(CONFIG, "tools/call", { name: "echo", arguments: { x: 1 } });

		// First call is discover, second is the tools/call.
		expect(calls[0]?.body).toMatchObject({ method: "server/discover" });
		expect(calls[0]?.headers["Mcp-Method"]).toBe("server/discover");
		const call = calls[1];
		if (!call) throw new Error("Expected tools/call after discovery");
		expect(call.body).toMatchObject({ method: "tools/call" });
		expect(call.headers["MCP-Protocol-Version"]).toBe("2026-07-28");
		expect(call.headers["Mcp-Method"]).toBe("tools/call");
		expect(call.headers["Mcp-Name"]).toBe("echo");
		const meta = (call.body as { params: { _meta: Record<string, unknown> } })
			.params._meta;
		// clientCapabilities is required; Tedix also sends optional clientInfo.
		expect(meta["io.modelcontextprotocol/protocolVersion"]).toBe("2026-07-28");
		expect(meta["io.modelcontextprotocol/clientInfo"]).toMatchObject({
			name: "tedi-mcp-client",
		});
		expect(meta["io.modelcontextprotocol/clientCapabilities"]).toMatchObject({
			extensions: { "io.modelcontextprotocol/tasks": {} },
		});
	});
});

describe("mcp-client-core — bounded SDK PriorDiscovery reuse", () => {
	function installSdkFetch(methods: string[]) {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: unknown, init?: RequestInit) => {
				if (init?.method === "DELETE")
					return new Response(null, { status: 200 });
				const body = JSON.parse(String(init?.body ?? "{}")) as {
					id?: string | number;
					method?: string;
				};
				methods.push(body.method ?? "unknown");
				if (body.method === "server/discover") {
					return jsonResponse({
						jsonrpc: "2.0",
						id: body.id,
						result: {
							resultType: "complete",
							supportedVersions: ["2026-07-28"],
							capabilities: { tools: {} },
						},
					});
				}
				if (body.method === "tools/list") {
					return jsonResponse({
						jsonrpc: "2.0",
						id: body.id,
						result: { resultType: "complete", tools: [] },
					});
				}
				return jsonResponse({ jsonrpc: "2.0", id: body.id, result: {} });
			}),
		);
	}

	it("re-probes when credential invalidation changes the auth context", async () => {
		const methods: string[] = [];
		installSdkFetch(methods);
		let token = "first-token";
		const manager = new McpClientManager();
		await manager.connect("modern", {
			...CONFIG,
			headerFactory: async () => ({ Authorization: `Bearer ${token}` }),
			onCredentialInvalidate: () => {
				token = "rotated-token";
			},
		});
		await (
			manager as unknown as {
				reconnect: (serverId: string) => Promise<unknown>;
			}
		).reconnect("modern");
		expect(
			methods.filter((method) => method === "server/discover"),
		).toHaveLength(2);
	});
});

type RawPost = (
	c: McpServerConfig,
	m: string,
	p?: Record<string, unknown>,
) => Promise<unknown>;

describe("mcp-client-core — synchronous MRTR (input_required on tools/call)", () => {
	it("retries the original request with inputResponses + echoed requestState", async () => {
		const calls: FetchCall[] = [];
		let callN = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: unknown, init: RequestInit) => {
				const body = JSON.parse(String(init.body)) as {
					method: string;
					params?: Record<string, unknown>;
				};
				calls.push({
					url: String(_url),
					headers: { ...(init.headers as Record<string, string>) },
					body,
				});
				if (body.method === "server/discover")
					return jsonResponse(discoverBody(["2026-07-28"]));
				if (body.method === "tools/call") {
					callN += 1;
					// First call: synchronous input_required with an opaque requestState.
					if (callN === 1)
						return jsonResponse({
							jsonrpc: "2.0",
							id: "c",
							result: {
								resultType: "input_required",
								inputRequests: {
									approval_1: {
										method: "elicitation/create",
										params: { message: "Approve?" },
									},
								},
								requestState: "opaque-state-token",
							},
						});
					// Retry: completes.
					return jsonResponse({
						jsonrpc: "2.0",
						id: "c",
						result: { content: [{ type: "text", text: "done" }] },
					});
				}
				return jsonResponse({ jsonrpc: "2.0", id: "x", result: {} });
			}),
		);

		const seen: Record<string, unknown>[] = [];
		const manager = new McpClientManager();
		const post = (
			manager as unknown as { rawMcpPost: RawPost }
		).rawMcpPost.bind(manager);
		const out = await post(
			{
				url: CONFIG.url,
				onTaskInputRequired: async ({ inputRequests }) => {
					seen.push(inputRequests);
					return { approval_1: { ok: true } };
				},
			},
			"tools/call",
			{ name: "echo", arguments: { x: 1 } },
		);

		expect(out).toMatchObject({ content: [{ type: "text", text: "done" }] });
		expect(seen).toHaveLength(1);
		const toolCalls = calls.filter((c) => c.body.method === "tools/call");
		expect(toolCalls).toHaveLength(2);
		// Retry echoes requestState + carries inputResponses, keeping original args.
		expect(toolCalls[1]?.body).toMatchObject({
			params: {
				name: "echo",
				arguments: { x: 1 },
				inputResponses: { approval_1: { ok: true } },
				requestState: "opaque-state-token",
			},
		});
	});
});
