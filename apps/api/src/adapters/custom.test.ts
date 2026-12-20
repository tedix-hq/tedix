import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { CustomAdapter } from "./custom";
import { getByPath, setByPath } from "./custom-adapter-paths";
import {
	parseResponse,
	transformToLayoutItem,
} from "./custom-adapter-response";

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

function customAdapter(
	baseUrl: string,
	{
		categories,
		detail,
		totalPath,
	}: { categories?: string; detail?: string; totalPath?: string } = {},
) {
	return new CustomAdapter({
		id: "adapter-1",
		appId: "app-1",
		name: "example",
		displayName: null,
		adapterType: "custom",
		config: {
			baseUrl,
			endpoints: { search: "/search", detail, categories },
			itemsPath: "items",
			totalPath,
		},
		fieldMappings: null,
		verticals: null,
		enabled: true,
		priority: 0,
		createdAt: null,
		updatedAt: null,
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("CustomAdapter", () => {
	it.each([
		{ upstreamTotal: "120", totalResults: 1, hasMore: false },
		{ upstreamTotal: { count: 120 }, totalResults: 1, hasMore: false },
		{ upstreamTotal: 120, totalResults: 120, hasMore: true },
	])(
		"uses $totalResults results for upstream total $upstreamTotal",
		async ({ upstreamTotal, totalResults, hasMore }) => {
			vi.stubGlobal(
				"fetch",
				vi.fn().mockResolvedValue(
					Response.json({
						items: [{ id: "item-1", title: "Example item" }],
						meta: { total: upstreamTotal },
					}),
				),
			);
			const adapter = customAdapter("https://example.com", {
				totalPath: "meta.total",
			});

			await expect(
				adapter.search("example", {}, { env: {} }),
			).resolves.toMatchObject({
				success: true,
				items: [{ id: "item-1" }],
				totalResults,
				hasMore,
			});
		},
	);

	it("normalizes wrapped categories and skips incomplete entries", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(
				Response.json({
					categories: [{ _id: 7, title: "Books", count: 0 }, { id: "draft" }],
				}),
			),
		);
		const adapter = customAdapter("https://example.com", {
			categories: "/categories",
		});

		await expect(adapter.getCategories({ env: {} })).resolves.toEqual([
			{ id: "7", name: "Books", count: 0 },
		]);
	});

	it.each([
		"http://localhost:8787",
		"https://api.tedix.dev",
		"http://169.254.169.254",
	])("never fetches a tenant-set base URL on %s", async (baseUrl) => {
		const fetcher = vi.fn().mockResolvedValue(Response.json({ items: [] }));
		vi.stubGlobal("fetch", fetcher);
		const adapter = customAdapter(baseUrl);

		const result = await adapter.search("example", {}, { env: {} });

		expect(result.success).toBe(false);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it.each([200, 500])(
		"caps a search response with status %s",
		async (status) => {
			const body = new ReadableStream({
				start(controller) {
					controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES + 1));
					controller.close();
				},
			});
			vi.stubGlobal(
				"fetch",
				vi.fn().mockResolvedValue(new Response(body, { status })),
			);

			const adapter = customAdapter("https://example.com");
			await expect(
				adapter.search("example", {}, { env: {} }),
			).resolves.toMatchObject({
				success: false,
				errorCode: "BAD_GATEWAY",
				error: "Custom adapter response exceeds the 5 MiB limit",
			});
		},
	);

	it.each([
		["/:id", "//evil.example/x", "/%2F%2Fevil.example%2Fx"],
		[
			"/{id}/:id/{id}/:id",
			"../x?#",
			"/..%2Fx%3F%23/..%2Fx%3F%23/..%2Fx%3F%23/..%2Fx%3F%23",
		],
	])("encodes detail IDs in %s", async (detail, id, expectedPath) => {
		const fetcher = vi
			.fn()
			.mockResolvedValue(
				Response.json({ items: { id: "item-1", title: "Example item" } }),
			);
		vi.stubGlobal("fetch", fetcher);
		const adapter = customAdapter("https://example.com", { detail });

		await expect(adapter.getById(id, { env: {} })).resolves.toMatchObject({
			id: "item-1",
		});
		expect(fetcher).toHaveBeenCalledExactlyOnceWith(
			`https://example.com${expectedPath}`,
			expect.objectContaining({ method: "GET" }),
		);
	});

	it("rejects detail endpoints outside the configured origin", async () => {
		const fetcher = vi.fn();
		vi.stubGlobal("fetch", fetcher);
		const adapter = customAdapter("https://example.com", {
			detail: "https://other.example/{id}",
		});

		await expect(adapter.getById("item-1", { env: {} })).resolves.toBeNull();
		expect(fetcher).not.toHaveBeenCalled();
	});
});

describe("custom adapter response limit", () => {
	it("rejects an oversized Content-Length without pulling the body", async () => {
		const pull = vi.fn();
		const cancel = vi.fn();
		const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
		const response = new Response(body, {
			headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) },
		});

		await expect(
			parseResponse(response, { baseUrl: "https://example.com" }),
		).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "Custom adapter response exceeds the 5 MiB limit",
		});
		expect(pull).not.toHaveBeenCalled();
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("stops a streamed XML response even when Content-Length is understated", async () => {
		const chunk = new Uint8Array(1024 * 1024);
		const pull = vi.fn((controller: ReadableStreamDefaultController) => {
			controller.enqueue(chunk);
		});
		const cancel = vi.fn();
		const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
		const response = new Response(body, { headers: { "content-length": "1" } });

		await expect(
			parseResponse(response, {
				baseUrl: "https://example.com",
				responseFormat: "xml",
			}),
		).rejects.toMatchObject({ code: "BAD_GATEWAY" });
		expect(pull).toHaveBeenCalledTimes(6);
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("accepts JSON at the byte limit with UTF-8 split across chunks", async () => {
		const bytes = new TextEncoder().encode(
			`${" ".repeat(MAX_RESPONSE_BYTES - 4)}"é"`,
		);
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(bytes.subarray(0, bytes.length - 2));
				controller.enqueue(bytes.subarray(bytes.length - 2));
				controller.close();
			},
		});

		await expect(
			parseResponse(new Response(body), { baseUrl: "https://example.com" }),
		).resolves.toBe("é");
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

describe("custom adapter paths", () => {
	it("sets array index paths that getByPath reads back", () => {
		const obj: Record<string, unknown> = {};
		setByPath(obj, "a.items[0].name", "x");
		expect(obj).toEqual({ a: { items: [{ name: "x" }] } });
		expect(getByPath(obj, "a.items[0].name")).toBe("x");
	});

	it("getByPath reads only own properties", () => {
		expect(getByPath({}, "__proto__")).toBeUndefined();
		expect(getByPath({}, "constructor")).toBeUndefined();
		expect(getByPath({ a: { toString: 1 } }, "a.toString")).toBe(1);
		expect(getByPath({ a: {} }, "a.toString")).toBeUndefined();
	});
});
