import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { CustomAdapter } from "./custom";
import { transformToLayoutItem } from "./custom-adapter-response";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("CustomAdapter", () => {
	it.each([
		"http://localhost:8787",
		"https://api.tedix.dev",
		"http://169.254.169.254",
	])("never fetches a tenant-set base URL on %s", async (baseUrl) => {
		const fetcher = vi.fn().mockResolvedValue(Response.json({ items: [] }));
		vi.stubGlobal("fetch", fetcher);
		const adapter = new CustomAdapter({
			id: "adapter-1",
			appId: "app-1",
			name: "example",
			displayName: null,
			adapterType: "custom",
			config: { baseUrl, endpoints: { search: "/search" }, itemsPath: "items" },
			fieldMappings: null,
			verticals: null,
			enabled: true,
			priority: 0,
			createdAt: null,
			updatedAt: null,
		});

		const result = await adapter.search("example", {}, { env: {} });

		expect(result.success).toBe(false);
		expect(fetcher).not.toHaveBeenCalled();
	});
});

it("keeps the configured adapter identity alongside mapped metadata", () => {
	const item = transformToLayoutItem(
		{
			id: "item-1",
			title: "Example item",
			metadata: {
				source: "upstream",
				adapterId: "upstream-adapter",
				appId: "upstream-app",
				category: "books",
			},
		},
		{ metadata: "metadata" },
		{ name: "example", id: "adapter-1", appId: "app-1" },
	);

	expect(item?.metadata).toEqual({
		source: "example",
		adapterId: "adapter-1",
		appId: "app-1",
		category: "books",
	});
});
