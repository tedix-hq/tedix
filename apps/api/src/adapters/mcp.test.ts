import type { McpAdapterConfig } from "@tedix/db/schema/adapters";
import { expect, it, vi } from "vite-plus/test";
import { callMcpTool } from "../lib/mcp-client";
import type { AdapterContext } from "./base";
import { McpAdapter } from "./mcp";

vi.mock("../lib/mcp-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/mcp-client")>()),
	callMcpTool: vi.fn(),
}));

function createAdapter(config: Partial<McpAdapterConfig> = {}) {
	return new McpAdapter({
		id: "adapter-1",
		appId: "app-1",
		name: "example",
		displayName: null,
		adapterType: "mcp",
		config: {
			serverUrl: "https://provider.example/mcp",
			toolMap: { search: "search_products" },
			...config,
		},
		fieldMappings: { title: "labels[0]" },
		verticals: null,
		enabled: true,
		priority: 0,
		createdAt: null,
		updatedAt: null,
	});
}

it("routes category and search calls through the gateway and maps the configured response paths", async () => {
	const service = {
		async fetch() {
			expect(this).toBe(service);
			return new Response();
		},
	};
	const env = {
		MCP_SERVICE: service,
		MCP_URL: "https://gateway.example",
		PLATFORM_SERVICE_TOKEN: "test-token",
	} as unknown as AdapterContext["env"];
	const adapter = createAdapter({
		auth: {
			type: "service-binding",
			organizationId: "org-example",
			mcpSlug: "catalog",
		},
		toolMap: { categoryRef: "find_category", search: "search_products" },
		categoryRefIdPath: "matches[0].id",
		itemsPath: "_meta.products",
		totalPath: "_meta.count",
		timeout: 2500,
	});
	const call = vi.mocked(callMcpTool);
	call.mockClear();
	call
		.mockResolvedValueOnce({
			success: true,
			latencyMs: 1,
			rawResult: { structuredContent: { matches: [{ id: "cat-1" }] } },
		})
		.mockResolvedValueOnce({
			success: true,
			latencyMs: 1,
			rawResult: {
				structuredContent: { items: [] },
				_meta: {
					products: [{ id: "one", labels: ["Example"], price: "1.234,56 €" }],
					count: "2",
				},
			},
		});

	const result = await adapter.search(
		"example",
		{ category: "electronics" },
		{ env },
	);

	expect(result).toMatchObject({
		success: true,
		items: [{ id: "one", title: "Example", price: { amount: 1234.56 } }],
		totalResults: 2,
		hasMore: true,
	});
	expect(call).toHaveBeenCalledTimes(2);
	const gatewayOptions = {
		timeout: 2500,
		signal: undefined,
		fetchFn: expect.any(Function),
		headers: {
			"X-Service-Binding": "true",
			"X-Tedix-Org-Id": "org-example",
			"X-Tedix-Host": "catalog.gateway.example",
			Authorization: "Bearer test-token",
		},
	};
	expect(call).toHaveBeenNthCalledWith(
		1,
		"https://gateway.example/mcp",
		"find_category",
		expect.objectContaining({ category: "electronics" }),
		gatewayOptions,
	);
	expect(call).toHaveBeenNthCalledWith(
		2,
		"https://gateway.example/mcp",
		"search_products",
		expect.objectContaining({ categoryRefId: "cat-1" }),
		gatewayOptions,
	);
	await call.mock.calls[1]?.[3]?.fetchFn?.("https://gateway.example/mcp");
});

it("preserves tool errors from a direct MCP search", async () => {
	const call = vi.mocked(callMcpTool);
	call.mockClear();
	call.mockResolvedValueOnce({
		success: true,
		latencyMs: 1,
		rawResult: {
			isError: true,
			content: [{ type: "text", text: " Provider refused the search " }],
		},
	});

	await expect(
		createAdapter().search("example", {}, { env: {} }),
	).resolves.toMatchObject({
		success: false,
		errorCode: "mcp_error",
		error: "Provider refused the search",
	});
	expect(call).toHaveBeenCalledWith(
		"https://provider.example/mcp",
		"search_products",
		{ query: "example", userText: "example" },
		{
			timeout: 15000,
			signal: undefined,
			headers: undefined,
			fetchFn: undefined,
		},
	);
});
