import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { scanApp } from "./mcp-scan-app";
import { MCP_SCAN_WORKFLOW_LIST_LIMITS } from "./mcp-scan-diagnostics";
import type { AppScanInfo } from "./mcp-scan-types";

vi.mock("../lib/mcp-client-scan", () => ({
	connectMcpServer: async () => ({ wafProvider: "test WAF" }),
}));

const app: AppScanInfo = {
	id: "catalog-app",
	name: "Catalog app",
	baseUrl: "https://mcp.example.test",
	mcpEndpointNormalized: "https://mcp.example.test/",
	toolSource: "upstream_mcp",
};

afterEach(() => vi.unstubAllGlobals());

describe("public MCP manifest fallback", () => {
	it("cancels an oversized response without relying on Content-Length", async () => {
		const cancel = vi.fn();
		const encoder = new TextEncoder();
		const response = new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(encoder.encode('{"tools":[{"name":"example"}]}'));
					controller.enqueue(encoder.encode(" ".repeat(1_000_000)));
				},
				cancel,
			}),
		);
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

		const result = await scanApp({} as CloudflareEnv, app, 1000);

		expect(cancel).toHaveBeenCalledOnce();
		expect(result.status).toBe("blocked");
		expect(result.tools).toBeUndefined();
	});

	it("caps each manifest inventory list and marks it as incomplete", async () => {
		const limits = MCP_SCAN_WORKFLOW_LIST_LIMITS;
		const tools = Array.from({ length: limits.tools + 1 }, (_, index) => ({
			name: `tool-${index}`,
		}));
		const resources = Array.from(
			{ length: limits.resources + 1 },
			(_, index) => ({ uri: `example://resource/${index}` }),
		);
		const prompts = Array.from({ length: limits.prompts + 1 }, (_, index) => ({
			name: `prompt-${index}`,
		}));
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(Response.json({ tools, resources, prompts })),
		);

		const result = await scanApp({} as CloudflareEnv, app, 1000);

		expect(result.tools?.map(({ name }) => name)).toEqual(
			tools.slice(0, limits.tools).map(({ name }) => name),
		);
		expect(result.resources).toHaveLength(limits.resources);
		expect(result.prompts).toHaveLength(limits.prompts);
		expect(result.listsTruncated).toMatchObject({
			tools: true,
			resources: true,
			prompts: true,
		});
	});
});
