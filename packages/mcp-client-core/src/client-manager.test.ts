import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/client";
import { SsrfBlockedError } from "@tedix/ssrf-guard";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { McpClientManager } from "./client-manager.js";

afterEach(() => vi.unstubAllGlobals());

describe("McpClientManager SSRF containment", () => {
	it("does not let a configured endpoint reach another Tedix internal host", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const manager = new McpClientManager();

		await expect(
			manager.connectStatelessSnapshot("blocked", {
				url: "https://api.tedix.dev/internal",
			}),
		).rejects.toBeInstanceOf(SsrfBlockedError);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("private provider proof transport", () => {
	it("keeps concurrent proofs in per-call metadata, never connection headers or arguments", async () => {
		const manager = new McpClientManager();
		const proofsByCode: Record<string, unknown> = {};
		const headersAndArguments: string[] = [];
		const results: Record<string, unknown> = {
			"server/discover": { supportedVersions: ["2026-07-28"] },
			"tools/list": { tools: [] },
			"resources/list": { resources: [] },
			"resources/templates/list": { resourceTemplates: [] },
			"prompts/list": { prompts: [] },
			"tools/call": { content: [] },
		};
		vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
			const { id, method, params } = JSON.parse(String(init.body)) as {
				id: string;
				method: string;
				params?: {
					arguments?: { code: string };
					_meta?: Record<string, unknown>;
				};
			};
			headersAndArguments.push(
				JSON.stringify({
					headers: [...new Headers(init.headers)],
					arguments: params?.arguments,
				}),
			);
			if (method === "tools/call" && params?.arguments) {
				proofsByCode[params.arguments.code] =
					params._meta?.["tedix/embedded-session"];
			}
			return Response.json({
				jsonrpc: "2.0",
				id,
				result: results[method],
			});
		});
		await manager.connectStatelessSnapshot("provider", {
			url: "https://provider.mcp.tedix.dev/mcp",
		});
		await Promise.all(
			Object.entries({ first: "proof-one", second: "proof-two" }).map(
				([code, proof]) =>
					manager.callTool(
						"provider",
						"code",
						{ code },
						{ privateMeta: { "tedix/embedded-session": proof } },
					),
			),
		);
		await manager.callTool("provider", "code", { code: "ordinary" });
		expect(proofsByCode).toStrictEqual({
			first: "proof-one",
			second: "proof-two",
			ordinary: undefined,
		});
		expect(headersAndArguments.join("\n")).not.toContain("proof-");
	});
});

describe("SDK output schema refresh", () => {
	it("refreshes the cached tools after validation failure without replaying the action", async () => {
		const failure = new ProtocolError(
			ProtocolErrorCode.InvalidParams,
			"Structured content does not match the tool's output schema: additionalProperties",
		);
		const callTool = vi.fn().mockRejectedValue(failure);
		const outputSchema = {
			type: "object",
			properties: { tags: { type: "array" } },
		};
		const listTools = vi.fn().mockResolvedValue({
			tools: [
				{ name: "get_item", inputSchema: { type: "object" }, outputSchema },
			],
		});
		const manager = new McpClientManager(1, { deferOptionalDiscovery: true });
		const internal = manager as unknown as {
			connections: Map<string, unknown>;
		};
		internal.connections.set("provider", {
			mode: "sdk",
			info: { serverId: "provider" },
			config: { url: "https://provider.example/mcp" },
			tools: [{ name: "get_item", inputSchema: { type: "object" } }],
			resources: [],
			resourceTemplates: [],
			prompts: [],
			guidance: [],
			client: {
				callTool,
				listTools,
				getServerCapabilities: () => ({ tools: {} }),
			},
		});
		await expect(manager.callTool("provider", "get_item", {})).rejects.toBe(
			failure,
		);
		expect(callTool).toHaveBeenCalledTimes(1);
		expect(listTools).toHaveBeenCalledWith(undefined, { cacheMode: "refresh" });
		expect(manager.listTools("provider")[0]?.outputSchema).toEqual(
			outputSchema,
		);
	});
});
