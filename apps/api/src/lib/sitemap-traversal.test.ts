import type { DbClient } from "@tedix/db/client";
import type { ContentSource } from "@tedix/db/schema/content-sources";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { ContentIndexEnv } from "../integrations/ai-search/content-index";
import { syncContentSource } from "../rpc/routers/content-indexing";
import { discoverContentUrls } from "../workflows/content-ingestion-discovery";
const fetchSitemap = vi.fn<(url: string) => Promise<Response>>();
const sitemapUrl = (name: string) => `https://example.com/${name}.xml`;
const root = sitemapUrl("root");
const source: ContentSource = {
	id: "source",
	appId: "app",
	sourceType: "sitemap",
	sourceUrl: root,
	title: null,
	lastIngestedAt: null,
	lastIngestStatus: null,
	documentCount: null,
	config: null,
	lastError: null,
	createdAt: null,
	updatedAt: null,
};

function serveSitemaps(indexes: Map<string, string[]>) {
	fetchSitemap.mockImplementation(async (url) => {
		const children = indexes.get(url) ?? [];
		const entries = children.map(
			(child) => `<sitemap><loc>${child}</loc></sitemap>`,
		);
		return new Response(`<sitemapindex>${entries.join("")}</sitemapindex>`);
	});
}

describe.each([
	{
		name: "discovery",
		run: async () => {
			expect(await discoverContentUrls(undefined, source)).toEqual([]);
		},
	},
	{
		name: "sync",
		run: async () => {
			expect(
				await syncContentSource(
					undefined,
					{} as DbClient,
					{} as ContentIndexEnv,
					source.appId,
					"app",
					"private",
					source,
				),
			).toEqual({ success: true, discovered: 0, ingested: 0 });
		},
	},
])("sitemap $name", ({ run }) => {
	beforeEach(() => {
		fetchSitemap.mockReset();
		vi.stubGlobal("fetch", fetchSitemap);
	});
	afterEach(() => vi.unstubAllGlobals());

	it("fetches a self-referencing index only once per run", async () => {
		fetchSitemap.mockResolvedValueOnce(
			new Response(
				`<sitemapindex><sitemap><loc>${root}</loc></sitemap></sitemapindex>`,
			),
		);
		await run();
		expect(fetchSitemap).toHaveBeenCalledTimes(1);
	});

	it("skips references already visited on another branch", async () => {
		const left = sitemapUrl("left");
		const right = sitemapUrl("right");
		const shared = sitemapUrl("shared");
		serveSitemaps(
			new Map([
				[root, [left, right]],
				[left, [shared]],
				[right, [shared]],
			]),
		);
		await run();
		expect(fetchSitemap.mock.calls.map(([url]) => url)).toEqual([
			root,
			left,
			shared,
			right,
		]);
	});

	it("stops descending after three nested levels", async () => {
		const chain = [
			root,
			...Array.from({ length: 4 }, (_, depth) =>
				sitemapUrl(`level-${depth + 1}`),
			),
		];
		serveSitemaps(
			new Map(
				chain
					.slice(0, -1)
					.map((url, index) => [url, chain.slice(index + 1, index + 2)]),
			),
		);
		await run();
		expect(fetchSitemap.mock.calls.map(([url]) => url)).toEqual(
			chain.slice(0, 4),
		);
	});

	it("shares a 50-fetch nested budget across the whole traversal", async () => {
		const branch = sitemapUrl("branch");
		const children = Array.from({ length: 55 }, (_, index) =>
			sitemapUrl(`child-${index}`),
		);
		serveSitemaps(
			new Map([
				[root, [branch, sitemapUrl("sibling")]],
				[branch, children],
			]),
		);
		await run();
		expect(fetchSitemap.mock.calls.map(([url]) => url)).toEqual([
			root,
			branch,
			...children.slice(0, 49),
		]);
	});
});
