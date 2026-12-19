import type { ContentSource } from "@tedix/db/schema/content-sources";
import { expect, it, vi } from "vite-plus/test";
import { indexContentDocument } from "../integrations/ai-search/content-index";
import {
	extractLinks,
	scrapeMarkdownPage,
} from "../integrations/browser-run/client";
import { fetchContentSourceXml } from "../lib/content-source-fetch";
import { syncContentSource } from "../rpc/routers/content-indexing";
import { discoverContentUrls } from "./content-ingestion-discovery";

vi.mock("../integrations/ai-search/content-index", () => ({
	indexContentDocument: vi.fn(),
}));
vi.mock("../integrations/browser-run/client", () => ({
	extractLinks: vi.fn(),
	scrapeMarkdownPage: vi.fn(),
}));
vi.mock("../lib/content-source-fetch", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/content-source-fetch")>()),
	fetchContentSourceXml: vi.fn(),
}));

const sourceUrl = "https://example.com/sitemap.xml";
const urls = Array.from(
	{ length: 250 },
	(_, index) => `https://example.com/docs/${index}`,
);

it.each([
	{ maxItems: -1, expected: 1 },
	{ maxItems: "abc", expected: 100 },
	{ maxItems: 100_000, expected: 200 },
	{ maxItems: 2.5, expected: 100 },
	{ maxItems: undefined, expected: 100 },
])(
	"uses a limit of $expected in discovery and indexing for maxItems=$maxItems",
	async ({ maxItems, expected }) => {
		const config = maxItems === undefined ? null : { maxItems };
		const websiteUrl = "https://example.com";
		vi.mocked(extractLinks).mockResolvedValue({ url: websiteUrl, links: urls });
		vi.mocked(fetchContentSourceXml).mockImplementation(async () => {
			const entries = urls.map((url) => `<url><loc>${url}</loc></url>`);
			return {
				xml: `<urlset>${entries.join("")}</urlset>`,
				status: 200,
				statusText: "OK",
			};
		});
		vi.mocked(scrapeMarkdownPage).mockImplementation(async (_binding, url) => ({
			url,
			finalUrl: url,
			markdown: "# Guide",
			metadata: {},
		}));
		vi.mocked(indexContentDocument).mockClear();

		const browser = {} as CloudflareEnv["BROWSER"];
		expect(
			await discoverContentUrls(browser, {
				sourceType: "website",
				sourceUrl: websiteUrl,
				config,
			}),
		).toEqual(urls.slice(0, expected));
		expect(extractLinks).toHaveBeenLastCalledWith(browser, websiteUrl, {
			limit: expected,
			timeoutMs: 30_000,
		});
		expect(
			await discoverContentUrls(browser, {
				sourceType: "sitemap",
				sourceUrl,
				config,
			}),
		).toEqual(urls.slice(0, expected));

		const source = {
			id: "source-1",
			sourceType: "sitemap",
			sourceUrl,
			config,
		} as ContentSource;
		vi.useFakeTimers();
		try {
			const result = syncContentSource(
				browser,
				{} as Parameters<typeof syncContentSource>[1],
				{} as Parameters<typeof syncContentSource>[2],
				"app-1",
				"docs",
				"private",
				source,
			);
			await vi.runAllTimersAsync();
			expect(await result).toEqual({
				success: true,
				discovered: expected,
				ingested: expected,
			});
			expect(indexContentDocument).toHaveBeenCalledTimes(expected);
		} finally {
			vi.useRealTimers();
		}
	},
);
