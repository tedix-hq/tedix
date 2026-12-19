import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { applyEdgeCacheHeaders } from "./edge-cache-headers";
import { nativePageBodyChange, nativePageUpdateId } from "./native-page-cache";
import {
	anonymousPageRequest,
	cachedTenantPage,
	pageCacheEligible,
	pageCacheKey,
	pageCachePolicy,
	PAGE_CACHE_STATUS_HEADER,
	type PageCacheIdentity,
} from "./tenant-page-cache";

afterEach(() => vi.restoreAllMocks());

it("does not narrow ambiguous native writes to a single cache entry", () => {
	for (const sql of [
		"update ec_pages set content = ? where id = ? or id = ?",
		"update ec_pages set content = (select content from ec_pages where id = ?) where id = ?",
		"update ec_pages set content = '?' where id = ?",
		"update ec_pages set content = ? where id = ?; update options set value = ?",
	])
		expect(nativePageUpdateId(sql, ["body", "entry-a"])).toBeUndefined();
	const before = {
		status: "published",
		content: "before",
		title: "Page",
		slug: "page",
	};
	for (const change of [
		{ slug: "new" },
		{ status: "draft" },
		{ locale: "de" },
	]) {
		expect(
			nativePageBodyChange(before, { ...before, content: "after", ...change }),
		).toBe(false);
	}
});

const identity: PageCacheIdentity = {
	siteId: "site-a",
	slug: "acme",
	restoreEpoch: 1,
	bundleEtag: "etag-1",
	bundleVersion: 7,
	contentRevision: "revision-1",
};

function html(body: string, headers: Record<string, string> = {}): Response {
	return new Response(body, {
		headers: { "Content-Type": "text/html; charset=utf-8", ...headers },
	});
}

class MemoryCache {
	private readonly entries = new Map<string, Response>();
	async match(request: Request): Promise<Response | undefined> {
		return this.entries.get(request.url)?.clone();
	}
	async put(request: Request, response: Response): Promise<void> {
		this.entries.set(
			request.url,
			new Response(await response.arrayBuffer(), response),
		);
	}
}

const staleAt = 1_801_000;

function startPage(
	cache: Cache | MemoryCache,
	key: Request,
	render: () => Promise<Response>,
	now = staleAt,
	pathname = "/blog",
) {
	const background: Promise<unknown>[] = [];
	const response = cachedTenantPage({
		cache: cache as Cache,
		key,
		templateSlug: "marketing",
		pathname,
		waitUntil: (promise) => background.push(promise),
		render,
		now: () => now,
	});
	return { response, background, finish: () => Promise.all(background) };
}

describe("tenant page cache key", () => {
	it("keeps cache paths distinct across tenants and invalidation revisions", async () => {
		const request = new Request("https://acme.example/blog");
		const tenantUrl = new URL("https://acme.cms.example/blog");
		const key = (req: Request, change: Partial<PageCacheIdentity> = {}) =>
			pageCacheKey(req, tenantUrl, { ...identity, ...change });
		const keys = await Promise.all([
			key(request),
			key(request, { siteId: "site-b" }),
			key(request, { slug: "other" }),
			key(request, { restoreEpoch: 2 }),
			key(request, { bundleEtag: "etag-2" }),
			key(request, { contentRevision: "revision-2" }),
			key(new Request("https://other.example/blog")),
			key(
				new Request("https://acme.example/blog", {
					headers: { "X-Forwarded-Host": "evil.example" },
				}),
			),
		]);
		// The Cache API can ignore hostnames, so URL inequality alone isn't enough.
		expect(new Set(keys.map(({ url }) => new URL(url).pathname)).size).toBe(
			keys.length,
		);
	});

	it("renders and caches the app directory by its selected filters", async () => {
		const request = new Request(
			"https://acme.example/apps/?source=claude&sortBy=name&sortDir=asc&health=requires_auth&category=PRODUCTIVITY&utm_source=x",
		);
		const filtered = anonymousPageRequest(request, "tedix");
		expect(new URL(filtered.url).search).toBe(
			"?category=PRODUCTIVITY&health=requires_auth&sortBy=name&sortDir=asc&source=claude",
		);
		const key = (r: Request) =>
			pageCacheKey(r, new URL(r.url), identity, "tedix");
		expect((await key(request)).url).not.toBe(
			(await key(new Request("https://acme.example/apps/"))).url,
		);
	});

	it("uses the same allowlisted search params for keying and rendering", async () => {
		const key = (search: string) =>
			pageCacheKey(
				new Request(`https://acme.example/blog${search}`),
				new URL(`https://acme.cms.example/blog${search}`),
				identity,
				"tedix",
			);
		const tracked = "?utm_source=x&page=2&cb=42&q=cache";
		expect((await key(tracked)).url).toBe((await key("?q=cache&page=2")).url);
		expect((await key(tracked)).url).not.toBe(
			(await key("?page=3&q=cache")).url,
		);
		expect((await key(tracked)).url).not.toBe(
			(await key("?page=2&q=other")).url,
		);
		const request = new Request(`https://acme.example/blog${tracked}`, {
			headers: { cookie: "theme=dark", "x-forwarded-host": "acme.example" },
		});
		const anonymous = anonymousPageRequest(request, "tedix");
		expect(new URL(anonymous.url).search).toBe("?page=2&q=cache");
		expect(anonymous.headers.has("cookie")).toBe(false);
		expect(anonymous.headers.get("x-forwarded-host")).toBe("acme.example");
		expect(request.headers.get("cookie")).toBe("theme=dark");
	});
});

describe("tenant page cache eligibility and policy", () => {
	it("admits only anonymous GETs outside internal paths", () => {
		const eligible = (path: string, init?: RequestInit) => {
			const url = new URL(path, "https://a.example");
			return pageCacheEligible(new Request(url, init), url.pathname);
		};
		expect(eligible("/blog", { headers: { cookie: "theme=dark" } })).toBe(true);
		expect(eligible("/blog", { method: "HEAD" })).toBe(false);
		expect(
			eligible("/blog", { headers: { cookie: "theme=dark; DS=jwt" } }),
		).toBe(false);
		expect(eligible("/blog?_preview=x")).toBe(false);
		expect(eligible("/_emdash/admin")).toBe(false);
	});

	it("stores only declared or marketing-default public HTML", () => {
		expect(
			pageCachePolicy(
				html("catalog", {
					"Cache-Control":
						"public, max-age=0, s-maxage=300, stale-while-revalidate=86400",
				}),
				"marketing",
			),
		).toEqual({ freshSeconds: 300, staleSeconds: 86400 });
		expect(pageCachePolicy(html("x"), "unknown")).toBeNull();
		expect(
			pageCachePolicy(
				html("x", { "Cache-Control": "public, max-age=30" }),
				"tedix",
			),
		).toEqual({ freshSeconds: 30, staleSeconds: 0 });
		for (const cacheControl of ["private, max-age=60", "no-store", "public"])
			expect(
				pageCachePolicy(
					html("x", { "Cache-Control": cacheControl }),
					"marketing",
				),
			).toBeNull();
		expect(pageCachePolicy(html("x", { Vary: "*" }), "marketing")).toBeNull();
		expect(
			pageCachePolicy(
				new Response("x", {
					status: 404,
					headers: { "Content-Type": "text/html" },
				}),
				"marketing",
			),
		).toBeNull();
		expect(
			pageCachePolicy(
				new Response("<rss/>", {
					headers: {
						"Content-Type": "application/xml",
						"Cache-Control": "public, max-age=3600",
					},
				}),
				"marketing",
			),
		).toBeNull();
	});
});

describe("cachedTenantPage", () => {
	const key = new Request("https://acme.example/_tedix/page-cache/acme/k");

	it("keeps an explicit sitemap policy on a miss and a cache hit", async () => {
		const cache = new MemoryCache();
		const pathname = "/sitemap-apps.xml";
		const policy = "public, s-maxage=3600, stale-while-revalidate=7200";
		const render = async () =>
			new Response("<urlset/>", {
				headers: { "Content-Type": "application/xml", "Cache-Control": policy },
			});
		const miss = startPage(cache, key, render, 0, pathname);
		const checkPolicy = async (response: Response) => {
			const outgoing = applyEdgeCacheHeaders(response, "GET", pathname, true);
			expect(outgoing.headers.get("Cache-Control")).toBe(policy);
			expect(outgoing.headers.get("CDN-Cache-Control")).toBe("no-store");
			expect(await outgoing.text()).toBe("<urlset/>");
		};
		await checkPolicy(await miss.response);
		await miss.finish();
		const cached = await startPage(cache, key, render, 1000, pathname).response;
		expect(cached.headers.get(PAGE_CACHE_STATUS_HEADER)).toBe("HIT");
		await checkPolicy(cached);
		expect(
			pageCachePolicy(
				new Response("<urlset/>", {
					headers: { "Content-Type": "application/xml" },
				}),
				"marketing",
				pathname,
			),
		).toBeNull();
	});

	it("serves fresh HTML and declared text from the Worker cache", async () => {
		const cache = (caches as unknown as { default: Cache }).default;
		for (const [pathname, render] of [
			["/blog", async () => html("page")],
			[
				"/llms.txt",
				async () =>
					new Response("overview", {
						headers: {
							"Content-Type": "text/plain",
							"Cache-Control": "public, s-maxage=3600",
						},
					}),
			],
		] as const) {
			const url = new URL(pathname, "https://acme.example");
			const cacheKey = await pageCacheKey(new Request(url), url, identity);
			const miss = startPage(cache, cacheKey, render, 0, pathname);
			const initial = await miss.response;
			expect(initial.headers.get(PAGE_CACHE_STATUS_HEADER)).toBe("MISS");
			const body = await initial.text();
			await miss.finish();

			const hit = await startPage(
				cache,
				cacheKey,
				async () => {
					throw new Error("A fresh cache entry must not render again");
				},
				1000,
				pathname,
			).response;
			expect(hit.headers.get(PAGE_CACHE_STATUS_HEADER)).toBe("HIT");
			expect(hit.headers.get("Cache-Control")).toBeNull();
			expect(await hit.text()).toBe(body);
		}
	});

	it("passes through and never stores a response without a shareable policy", async () => {
		const cache = new MemoryCache();
		const { response } = startPage(
			cache,
			key,
			async () => html("secret", { "Set-Cookie": "s=1" }),
			0,
		);
		const bypass = await response;
		expect(bypass.headers.get(PAGE_CACHE_STATUS_HEADER)).toBe("BYPASS");
		expect(bypass.headers.get("Set-Cookie")).toBe("s=1");
		expect(await bypass.text()).toBe("secret");
		expect(await cache.match(key)).toBeUndefined();
	});
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

async function staleFixture(name: string) {
	const cache = new MemoryCache();
	const key = new Request(
		`https://fictional.example/_tedix/page-cache/${name}`,
	);
	const seed = startPage(cache, key, async () => html("stale"), 0);
	await (await seed.response).text();
	await seed.finish();
	return { cache, key };
}

describe("request-owned stale refresh reservations", () => {
	it("serves stale responses immediately and coalesces refreshes through the cache write", async () => {
		const { cache, key } = await staleFixture("concurrent");
		const rendered = deferred<Response>();
		const writeStarted = deferred<void>();
		const write = deferred<void>();
		const put = cache.put.bind(cache);
		vi.spyOn(cache, "put").mockImplementation(async (request, response) => {
			writeStarted.resolve();
			await write.promise;
			await put(request, response);
		});
		const render = vi.fn(() => rendered.promise);
		const first = startPage(cache, key, render);
		try {
			const stale = await first.response;
			expect(stale.headers.get(PAGE_CACHE_STATUS_HEADER)).toBe("STALE");
			expect(await stale.text()).toBe("stale");
			const duringRender = startPage(cache, key, render);
			expect(await (await duringRender.response).text()).toBe("stale");
			expect(duringRender.background).toHaveLength(0);
			rendered.resolve(html("fresh"));
			await writeStarted.promise;
			const duringWrite = startPage(cache, key, render);
			expect(await (await duringWrite.response).text()).toBe("stale");
			expect(duringWrite.background).toHaveLength(0);
		} finally {
			// Let the owner finish even if an assertion fails.
			rendered.reject(new Error("Refresh did not reach the cache write"));
			write.resolve();
			await first.finish();
		}
		const hit = await startPage(cache, key, render, staleAt + 1000).response;
		expect(await hit.text()).toBe("fresh");
		expect(render).toHaveBeenCalledOnce();
	});

	it("releases failed writes and synchronous render failures for a later retry", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cache, key } = await staleFixture("write-failure");
		vi.spyOn(cache, "put").mockRejectedValueOnce(
			new Error("Cache write failed"),
		);
		const first = startPage(cache, key, async () => html("not stored"));
		await (await first.response).text();
		await first.finish();
		const renderFailure = vi.fn(() => {
			throw new Error("Render failed synchronously");
		});
		const failed = startPage(cache, key, renderFailure);
		expect(await (await failed.response).text()).toBe("stale");
		await failed.finish();
		expect(renderFailure).toHaveBeenCalledOnce();
		const retry = startPage(cache, key, async () => html("recovered"));
		await (await retry.response).text();
		await retry.finish();
		expect(await (await cache.match(key))?.text()).toBe("recovered");
	});

	it("expires hung owners without letting old cleanup remove a newer owner", async () => {
		const { cache, key } = await staleFixture("expiry");
		const firstRender = deferred<Response>();
		const secondRender = deferred<Response>();
		const first = startPage(cache, key, () => firstRender.promise);
		await (await first.response).text();
		const second = startPage(cache, key, () => secondRender.promise, 1_861_001);
		await (await second.response).text();
		expect(second.background).toHaveLength(1);
		firstRender.resolve(html("uncacheable", { "Set-Cookie": "s=1" }));
		await first.finish();
		const third = startPage(
			cache,
			key,
			async () => html("unexpected"),
			1_861_002,
		);
		await (await third.response).text();
		expect(third.background).toHaveLength(0);
		secondRender.resolve(html("fresh"));
		await second.finish();
	});

	it("keeps distinct tenant fences independent", async () => {
		const firstFixture = await staleFixture("tenant-a-restore-1");
		const secondFixture = await staleFixture("tenant-b-restore-2");
		const render = deferred<Response>();
		const first = startPage(
			firstFixture.cache,
			firstFixture.key,
			() => render.promise,
		);
		const second = startPage(secondFixture.cache, secondFixture.key, async () =>
			html("other tenant"),
		);
		await (await first.response).text();
		await (await second.response).text();
		await second.finish();
		expect(
			await (await secondFixture.cache.match(secondFixture.key))?.text(),
		).toBe("other tenant");
		render.resolve(html("first tenant"));
		await first.finish();
	});
});

it("bounds reservation state without evicting active owners at capacity", async () => {
	const gate = deferred<void>();
	const owners: ReturnType<typeof startPage>[] = [];
	const fixtures = await Promise.all(
		Array.from({ length: 257 }, (_, i) => staleFixture(`capacity-${i}`)),
	);
	const render = () => gate.promise.then(() => html("fresh"));
	try {
		for (const { cache, key } of fixtures) {
			const owner = startPage(cache, key, render, 1_900_000);
			owners.push(owner);
			await (await owner.response).text();
		}
		const first = fixtures[0]!;
		const stillOwned = startPage(first.cache, first.key, render, 1_900_001);
		await (await stillOwned.response).text();
		expect(stillOwned.background).toHaveLength(0);
		const overflow = fixtures[256]!;
		const fallback = startPage(overflow.cache, overflow.key, render, 1_900_001);
		owners.push(fallback);
		await (await fallback.response).text();
		expect(fallback.background).toHaveLength(1);
	} finally {
		gate.resolve();
		await Promise.all(owners.map((owner) => owner.finish()));
	}
});
