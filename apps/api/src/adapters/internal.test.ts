import type { AppAdapter } from "@tedix/db/schema/adapters";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { InternalAdapter } from "./internal";

afterEach(() => vi.unstubAllGlobals());

it("maps search parameters and nested response fields through the internal adapter", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
		Response.json({
			result: {
				items: [{}, { labels: ["Example"], offer: { amount: "12.50" } }],
				total: 3,
				source: "catalog",
			},
		}),
	);
	vi.stubGlobal("fetch", fetch);
	const adapter = new InternalAdapter({
		id: "catalog-adapter",
		adapterType: "internal",
		config: {
			endpoint: "/catalog/search",
			transport: "rest",
			method: "POST",
			staticParams: { locale: "en", pageSize: 8 },
			paramMap: { query: "term", limit: "pageSize" },
			limit: 6,
			itemsPath: "result.items",
			totalPath: "result.total",
			sourcePath: "result.source",
		},
		fieldMappings: { title: "labels[0]", "price.amount": "offer.amount" },
	} as AppAdapter);

	await expect(
		adapter.search(
			"example",
			{ offset: 0, inStock: false },
			{ env: { API_URL: "https://example.test" } },
		),
	).resolves.toMatchObject({
		success: true,
		items: [
			{
				id: "catalog-adapter-1",
				title: "Example",
				price: { amount: 12.5, currency: "EUR" },
			},
		],
		totalResults: 3,
		hasMore: true,
		source: "catalog",
	});
	const [url, request] = fetch.mock.calls[0] ?? [];
	expect(url).toBe("https://example.test/v1/catalog/search");
	expect(request?.method).toBe("POST");
	expect(JSON.parse(String(request?.body))).toEqual({
		locale: "en",
		pageSize: 6,
		term: "example",
		q: "example",
		offset: 0,
		inStock: false,
	});
});
