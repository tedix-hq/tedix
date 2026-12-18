import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { CustomAdapter } from "./custom";
import {
	parseResponse,
	transformToLayoutItem,
} from "./custom-adapter-response";

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

function searchAdapter(baseUrl: string) {
	return new CustomAdapter({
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
}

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
		const adapter = searchAdapter(baseUrl);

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

			const adapter = searchAdapter("https://example.com");
			await expect(
				adapter.search("example", {}, { env: {} }),
			).resolves.toMatchObject({
				success: false,
				errorCode: "BAD_GATEWAY",
				error: "Custom adapter response exceeds the 5 MiB limit",
			});
		},
	);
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
