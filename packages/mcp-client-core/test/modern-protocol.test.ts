import { afterEach, expect, it, vi } from "vite-plus/test";
import { McpClientManager } from "../src/client-manager";
import { discoveryDigest } from "../src/discovery-cache";
import type { McpServerConfig } from "../src/types";

const CONFIG: McpServerConfig = { url: "https://srv.example/mcp" };

function reply(id: string | number, result: unknown): Response {
	return Response.json({ jsonrpc: "2.0", id, result });
}

afterEach(() => vi.unstubAllGlobals());

it("omits undefined object properties from the discovery digest", async () => {
	const digest = await discoveryDigest({ a: 1 });
	expect(await discoveryDigest({ a: 1, b: undefined })).toBe(digest);
	expect(await discoveryDigest({ a: 1, b: null })).not.toBe(digest);
});

it("rediscovers after credentials change before sending a modern tool call", async () => {
	let token = "legacy-token";
	const calls: { headers: Record<string, string>; body: unknown }[] = [];
	vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
		const body = JSON.parse(String(init.body)) as {
			id: string;
			method: string;
		};
		const headers = init.headers as Record<string, string>;
		calls.push({ headers, body });
		if (body.method === "server/discover") {
			return reply(body.id, {
				resultType: "complete",
				supportedVersions:
					headers.Authorization === "Bearer modern-token"
						? ["2026-07-28", "2025-11-25"]
						: ["2025-11-25"],
			});
		}
		return reply(body.id, { content: [] });
	});
	const config: McpServerConfig = {
		...CONFIG,
		headerFactory: async () => ({ Authorization: `Bearer ${token}` }),
	};
	const manager = new McpClientManager();

	await expect(
		manager.rawMcpPost(config, "tools/call", { name: "echo" }),
	).rejects.toThrow();
	token = "modern-token";
	await manager.rawMcpPost(config, "tools/call", { name: "echo" });

	expect(calls).toMatchObject([
		{
			headers: {
				Authorization: "Bearer legacy-token",
				"Mcp-Method": "server/discover",
			},
			body: { method: "server/discover" },
		},
		{
			headers: { Authorization: "Bearer modern-token" },
			body: { method: "server/discover" },
		},
		{
			headers: {
				Authorization: "Bearer modern-token",
				"MCP-Protocol-Version": "2026-07-28",
				"Mcp-Method": "tools/call",
				"Mcp-Name": "echo",
			},
			body: {
				method: "tools/call",
				params: {
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientCapabilities": {
							extensions: { "io.modelcontextprotocol/tasks": {} },
						},
					},
				},
			},
		},
	]);
});

it("re-probes SDK discovery with rotated credentials on reconnect", async () => {
	const discoveryAuth: (string | null)[] = [];
	vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
		if (init.method === "DELETE") return new Response();
		const body = JSON.parse(String(init.body)) as {
			id: string | number;
			method: string;
		};
		if (body.method === "server/discover") {
			discoveryAuth.push(new Headers(init.headers).get("Authorization"));
			return reply(body.id, {
				resultType: "complete",
				supportedVersions: ["2026-07-28"],
				capabilities: { tools: {} },
			});
		}
		return reply(body.id, { resultType: "complete", tools: [] });
	});
	let token = "first-token";
	const manager = new McpClientManager();
	await manager.connect("modern", {
		...CONFIG,
		headerFactory: async () => ({ Authorization: `Bearer ${token}` }),
		onCredentialInvalidate: () => {
			token = "rotated-token";
		},
	});
	await manager.reconnect("modern");

	expect(discoveryAuth).toEqual(["Bearer first-token", "Bearer rotated-token"]);
});

it("retries a tool call with the resolver's input and the server's request state", async () => {
	const attempts: unknown[] = [];
	vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
		const body = JSON.parse(String(init.body)) as {
			id: string;
			method: string;
		};
		if (body.method === "server/discover") {
			return reply(body.id, {
				resultType: "complete",
				supportedVersions: ["2026-07-28"],
			});
		}
		attempts.push(body);
		if (attempts.length === 1) {
			return reply(body.id, {
				resultType: "input_required",
				inputRequests: {
					approval_1: {
						method: "elicitation/create",
						params: { message: "Approve?" },
					},
				},
				requestState: "opaque-state-token",
			});
		}
		return reply(body.id, { content: [] });
	});
	const onTaskInputRequired = vi.fn(async () => ({ approval_1: { ok: true } }));
	const manager = new McpClientManager();

	await manager.rawMcpPost({ ...CONFIG, onTaskInputRequired }, "tools/call", {
		name: "echo",
		arguments: { x: 1 },
	});

	expect(onTaskInputRequired).toHaveBeenCalledTimes(1);
	expect(attempts).toMatchObject([
		{ method: "tools/call" },
		{
			method: "tools/call",
			params: {
				name: "echo",
				arguments: { x: 1 },
				inputResponses: { approval_1: { ok: true } },
				requestState: "opaque-state-token",
			},
		},
	]);
});
