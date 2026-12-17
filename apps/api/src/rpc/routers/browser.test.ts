import { createRouterClient } from "@orpc/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { browserContractRouter } from "./browser";

function createContext(quickAction: CloudflareEnv["BROWSER"]["quickAction"]) {
	return {
		authType: "user",
		db: {} as BaseContext["db"],
		env: {
			BROWSER: { quickAction },
			CF_ACCOUNT_ID: "account-1",
			CLOUDFLARE_API_TOKEN: "browser-token",
			ENVIRONMENT: "test",
		} as CloudflareEnv,
		headers: new Headers(),
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/browser"),
		user: {
			sub: "user-1",
			dct: "tenant-1",
			permissions: ["apps:read"],
			roles: [],
		},
	} as BaseContext;
}

function createClient(quickAction: CloudflareEnv["BROWSER"]["quickAction"]) {
	return createRouterClient(browserContractRouter, {
		context: createContext(quickAction),
	});
}

describe("browser router", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("returns screenshot base64 only when requested and under the byte cap", async () => {
		const png = new Uint8Array([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		]);
		const quickAction = vi.fn(
			async () =>
				new Response(png, {
					headers: {
						"content-type": "image/png",
						"x-browser-ms-used": "654",
					},
				}),
		) as unknown as CloudflareEnv["BROWSER"]["quickAction"];
		const client = createClient(quickAction);

		const result = await client.capturePage({
			url: "https://example.com",
			includeBase64: true,
			screenshotMaxBytes: 10,
		});

		expect(result.screenshot).toEqual({
			base64: "iVBORw0KGgo=",
			bytes: 8,
			contentType: "image/png",
		});
		expect(result.timing.browserMsUsed).toBe(654);
		expect(quickAction).toHaveBeenCalledWith(
			"screenshot",
			expect.objectContaining({
				url: "https://example.com",
			}),
		);
	});

	it("routes Kitesurf screenshots through the binding and validates the image", async () => {
		const png = new Uint8Array([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		]);
		const quickAction = vi.fn(
			async () =>
				new Response(png, {
					headers: {
						"content-type": "image/png",
						"x-browser-ms-used": "432",
					},
				}),
		) as unknown as CloudflareEnv["BROWSER"]["quickAction"];
		const restFetch = vi.fn();
		vi.stubGlobal("fetch", restFetch);
		const client = createClient(quickAction);

		const result = await client.capturePage({
			url: "https://example.com",
			engine: "kitesurf",
		});

		expect(result).toMatchObject({
			engine: "kitesurf",
			screenshot: { bytes: 8, contentType: "image/png" },
			timing: { browserMsUsed: 432 },
			transport: "workers-binding",
		});
		expect(quickAction).toHaveBeenCalledWith(
			"screenshot",
			expect.objectContaining({
				url: "https://example.com",
				browser: "kitesurf",
			}),
		);
		expect(restFetch).not.toHaveBeenCalled();
	});

	it.each([
		{ maxResponseChars: undefined, expectedLimit: 20_000 },
		{ maxResponseChars: 100_000, expectedLimit: 100_000 },
	])(
		"caps oversized extractJson results at $expectedLimit characters",
		async ({ maxResponseChars, expectedLimit }) => {
			const upstreamResult = { content: "a".repeat(100_001) };
			const quickAction = vi.fn(async () =>
				Response.json({ success: true, result: upstreamResult }),
			) as unknown as CloudflareEnv["BROWSER"]["quickAction"];
			const client = createClient(quickAction);

			const result = await client.extractJson({
				url: "https://example.com",
				prompt: "Extract content",
				maxResponseChars,
			});

			const serialized = JSON.stringify(upstreamResult, null, 2);
			expect(result.response).toEqual({
				chars: serialized.length,
				truncated: true,
				maxResponseChars: expectedLimit,
			});
			expect(result.result).toBe(serialized.slice(0, expectedLimit));
		},
	);

	it("preserves the structured extractJson result when it fits", async () => {
		const upstreamResult = { title: "Example" };
		const quickAction = vi.fn(async () =>
			Response.json({ success: true, result: upstreamResult }),
		) as unknown as CloudflareEnv["BROWSER"]["quickAction"];
		const client = createClient(quickAction);

		const result = await client.extractJson({
			url: "https://example.com",
			prompt: "Extract the title",
		});

		expect(result.result).toEqual(upstreamResult);
		expect(result.response).toMatchObject({ truncated: false });
	});

	it("rejects blank and semantically incomplete Markdown envelopes", async () => {
		const quickAction = vi.fn(async () =>
			Response.json({ success: true, result: "---\ntitle: Empty\n---\n" }),
		) as unknown as CloudflareEnv["BROWSER"]["quickAction"];
		const client = createClient(quickAction);

		await expect(
			client.extractMarkdown({ url: "https://example.com" }),
		).rejects.toThrow("empty Markdown document");
	});

	it("rejects screenshot responses without a supported image signature", async () => {
		const quickAction = vi.fn(
			async () =>
				new Response(new Uint8Array([1, 2, 3]), {
					headers: { "content-type": "image/png" },
				}),
		) as unknown as CloudflareEnv["BROWSER"]["quickAction"];
		const client = createClient(quickAction);

		await expect(
			client.capturePage({ url: "https://example.com" }),
		).rejects.toThrow("unusable image");
	});

	it("blocks loopback URLs before calling Browser Run", async () => {
		const quickAction = vi.fn(
			async () => new Response("not reached"),
		) as unknown as CloudflareEnv["BROWSER"]["quickAction"];
		const client = createClient(quickAction);

		await expect(
			client.extractLinks({ url: "http://localhost:8787" }),
		).rejects.toThrow("browser tools only accept public http(s) URLs");
		expect(quickAction).not.toHaveBeenCalled();
	});
});
