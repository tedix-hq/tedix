import { SsrfBlockedError } from "@tedix/ssrf-guard";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { syncContentSource } from "../rpc/routers/content-indexing";
import { discoverContentUrls } from "../workflows/content-ingestion-discovery";
import { fetchContentSource } from "./content-source-fetch";

vi.mock("../integrations/ai-search/content-index", () => ({
	indexContentDocument: vi.fn(),
}));

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("fetchContentSource", () => {
	it.each([
		"http://localhost/feed.xml",
		"http://10.0.0.5/sitemap.xml",
		"https://metadata.internal/doc.pdf",
	])("refuses %s", async (url) => {
		const fetcher = vi.fn();
		vi.stubGlobal("fetch", fetcher);
		await expect(fetchContentSource(url)).rejects.toBeInstanceOf(
			SsrfBlockedError,
		);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("refuses a redirect to a private address", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(
				new Response(null, {
					status: 302,
					headers: { Location: "http://127.0.0.1/secret" },
				}),
			),
		);
		await expect(
			fetchContentSource("https://example.com/sitemap.xml"),
		).rejects.toBeInstanceOf(SsrfBlockedError);
	});
});

describe.each(["rss", "sitemap"] as const)(
	"%s source fetch limits",
	(sourceType) => {
		const sourceUrl = "https://example.com/source.xml";
		const nestedUrl = "https://example.com/nested.xml";
		const source = { sourceType, sourceUrl, config: null };

		function stubXmlFetch(
			fetchXml: (signal: AbortSignal) => Promise<Response>,
		) {
			vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
				if (sourceType === "sitemap" && url === sourceUrl) {
					return new Response(
						`<sitemapindex><sitemap><loc>${nestedUrl}</loc></sitemap></sitemapindex>`,
					);
				}
				if (!init.signal) throw new Error("Missing XML fetch signal");
				return fetchXml(init.signal);
			});
		}

		async function expectBothPathsToFail(message: RegExp) {
			await expect(discoverContentUrls({} as never, source)).rejects.toThrow(
				message,
			);
			await expect(
				syncContentSource(
					undefined,
					{} as never,
					{} as never,
					"app",
					"docs",
					"private",
					{
						...source,
						id: "source",
						appId: "app",
						title: null,
						lastIngestedAt: null,
						lastIngestStatus: "pending",
						documentCount: 0,
						lastError: null,
						createdAt: null,
						updatedAt: null,
					},
				),
			).resolves.toEqual({
				success: false,
				error: expect.stringMatching(message),
			});
		}

		it.each(["headers", "body"])(
			"times out while waiting for %s",
			async (phase) => {
				const timeout = AbortSignal.timeout.bind(AbortSignal);
				const deadline = vi
					.spyOn(AbortSignal, "timeout")
					.mockImplementation(() => timeout(30));
				stubXmlFetch(async (signal) => {
					if (phase === "body") return new Response(new ReadableStream());
					signal.throwIfAborted();
					return new Promise<Response>((_, reject) => {
						signal.addEventListener("abort", () => reject(signal.reason), {
							once: true,
						});
					});
				});

				await expectBothPathsToFail(/timeout/i);
				expect(deadline.mock.calls).toEqual([[15_000], [15_000]]);
			},
		);

		it("stops reading an oversized body before EOF", async () => {
			const chunk = new Uint8Array(1024 * 1024);
			const pulls: number[] = [];
			stubXmlFetch(async () => {
				let count = 0;
				return new Response(
					new ReadableStream(
						{
							pull(controller) {
								controller.enqueue(chunk);
								if (++count === 20) controller.close();
							},
							cancel() {
								pulls.push(count);
							},
						},
						{ highWaterMark: 0 },
					),
				);
			});

			await expectBothPathsToFail(/exceeds the 10 MiB response limit/);
			expect(pulls).toEqual([11, 11]);
		});
	},
);
