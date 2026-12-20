import { expect, it, vi } from "vite-plus/test";
import { callMcpTool } from "../lib/mcp-client";
import { KlarnaAdapter } from "./klarna";

vi.mock("../lib/mcp-client", () => ({ callMcpTool: vi.fn() }));

const adapter = new KlarnaAdapter({
	id: "adapter-1",
	appId: "app-1",
	name: "klarna",
	displayName: null,
	adapterType: "klarna",
	config: { markets: ["DE"] },
	fieldMappings: null,
	verticals: null,
	enabled: true,
	priority: 0,
	createdAt: null,
	updatedAt: null,
});

const product = {
	id: "monitor-1",
	name: "Example monitor",
	url: "https://products.example/monitor-1",
};

it("prefers rich Klarna products and maps formatted prices and sorted offers", async () => {
	vi.mocked(callMcpTool).mockResolvedValueOnce({
		success: true,
		latencyMs: 1,
		rawResult: {
			_meta: {
				allProducts: [
					{
						...product,
						brand: null,
						rating: { average: "4.5", numberOfRatings: 12 },
						lowestPrice: { amount: " 1,234.50 ", currency: "EUR" },
						priceDrop: {
							oldPrice: { amount: "1 500.00", currency: "EUR" },
							percent: "17.7",
						},
						offers: [
							{
								merchantName: "Shop A",
								price: { amount: "1,300", currency: "EUR" },
								url: "https://shop-a.example/monitor-1",
							},
							{
								merchantName: "Shop B",
								price: { amount: "1,234.50", currency: "EUR" },
								shipping: { amount: "0.00", isFree: true },
								url: "https://shop-b.example/monitor-1",
								stockStatus: "IN_STOCK",
							},
						],
					},
				],
			},
			structuredContent: {
				products: [{ ...product, id: "fallback", price: "1234.50" }],
				hasMore: true,
			},
		},
	});

	await expect(
		adapter.search("monitor", {}, { env: {} }),
	).resolves.toMatchObject({
		success: true,
		hasMore: true,
		items: [
			{
				id: product.id,
				price: { amount: 1234.5, currency: "EUR", original: 1500 },
				savings: { amount: 265.5, percentage: 18 },
				rating: { value: 4.5, count: 12 },
				seller: { name: "Shop B" },
				offers: [
					{ merchantName: "Shop B", price: 1234.5, stockStatus: "in_stock" },
					{ merchantName: "Shop A", price: 1300 },
				],
				shipping: { cost: 0, free: true, currency: "EUR" },
				metadata: { source: "klarna", market: "DE" },
			},
		],
	});
});

it("maps structured Klarna products when rich products are unavailable", async () => {
	vi.mocked(callMcpTool).mockResolvedValueOnce({
		success: true,
		latencyMs: 1,
		rawResult: {
			_meta: { allProducts: [] },
			structuredContent: { products: [{ ...product, price: "1234.50" }] },
		},
	});

	const result = await adapter.search("monitor", {}, { env: {} });
	expect(result.items).toEqual([
		{
			id: product.id,
			title: product.name,
			url: product.url,
			metadata: { source: "klarna", market: "DE" },
		},
	]);
});
