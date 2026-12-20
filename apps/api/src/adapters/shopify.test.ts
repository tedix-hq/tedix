import { afterEach, expect, it, vi } from "vite-plus/test";
import { ShopifyAdapter } from "./shopify";

function createAdapter() {
	const config = {
		storeDomain: "example.myshopify.com",
		storefrontToken: "test-token",
	};
	return new ShopifyAdapter({
		id: "shopify-adapter",
		appId: "example-app",
		name: "shopify",
		displayName: null,
		adapterType: "shopify",
		config,
		fieldMappings: null,
		verticals: null,
		enabled: true,
		priority: 0,
		createdAt: null,
		updatedAt: null,
	});
}

function productPage(id: string, endCursor: string, hasNextPage: boolean) {
	const price = { amount: "10.00", currencyCode: "USD" };
	return Response.json({
		data: {
			products: {
				edges: [
					{
						cursor: endCursor,
						node: {
							id: `gid://shopify/Product/${id}`,
							title: `Product ${id}`,
							handle: `product-${id}`,
							availableForSale: true,
							priceRange: { minVariantPrice: price, maxVariantPrice: price },
							images: { edges: [] },
						},
					},
				],
				pageInfo: { endCursor, hasNextPage },
			},
		},
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
});

it("fetches the next Shopify products using the returned end cursor", async () => {
	const firstCursor = "eyJsYXN0X2lkIjoxfQ==";
	const lastCursor = "eyJsYXN0X2lkIjoyfQ==";
	const fetcher = vi.fn(async (_url: string, init: { body: string }) => {
		const { after } = JSON.parse(init.body).variables;
		if (after === null) return productPage("1", firstCursor, true);
		if (after === firstCursor) return productPage("2", lastCursor, false);
		return Response.json({ errors: [{ message: "Invalid cursor" }] });
	});
	vi.stubGlobal("fetch", fetcher);
	const adapter = createAdapter();
	const ctx = { env: {} };

	const first = await adapter.search("shoes", { limit: 1 }, ctx);
	expect(first).toMatchObject({
		success: true,
		items: [{ id: "1" }],
		hasMore: true,
		meta: { endCursor: firstCursor },
	});

	await expect(
		adapter.search(
			"shoes",
			{ limit: 1, cursor: first.meta?.endCursor ?? undefined },
			ctx,
		),
	).resolves.toMatchObject({
		success: true,
		items: [{ id: "2" }],
		hasMore: false,
		meta: { endCursor: lastCursor },
	});
});

it("sends a bounded Shopify page size and quoted filter values", async () => {
	const fetcher = vi.fn(async (_url: string, _init: RequestInit) =>
		productPage("1", "cursor", false),
	);
	vi.stubGlobal("fetch", fetcher);
	const adapter = createAdapter();
	const ctx = { env: {} };

	await adapter.search("x", { limit: 0, brand: "Acme Co" }, ctx);
	await adapter.search(
		"x",
		{ limit: 1000, category: 'Parts: "New" OR A\\B' },
		ctx,
	);
	await adapter.search("x", { limit: Number.NaN }, ctx);

	expect(
		fetcher.mock.calls.map(
			([, init]) => JSON.parse(String(init.body)).variables,
		),
	).toMatchObject([
		{ first: 1, query: 'x vendor:"Acme Co"' },
		{ first: 25, query: 'x product_type:"Parts: \\"New\\" OR A\\\\B"' },
		{ first: 10, query: "x" },
	]);
});

it("rejects numeric offsets before sending a Shopify request", async () => {
	const fetcher = vi.fn();
	vi.stubGlobal("fetch", fetcher);

	await expect(
		createAdapter().search("shoes", { offset: 1 }, { env: {} }),
	).resolves.toMatchObject({
		success: false,
		errorCode: "unsupported_offset",
	});
	expect(fetcher).not.toHaveBeenCalled();
});

it("reports Shopify as unhealthy when HTTP 200 contains GraphQL errors", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () =>
			Response.json(
				{
					errors: [
						{ message: "Access denied" },
						{ message: "Unsupported API version" },
					],
				},
				{ status: 200 },
			),
		),
	);

	await expect(createAdapter().healthCheck({ env: {} })).resolves.toMatchObject(
		{
			healthy: false,
			error: "Access denied; Unsupported API version",
		},
	);
});
