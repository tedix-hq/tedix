vi.mock("@tedix/db/queries/site-routing", () => ({
	getSiteRoutingPolicy: vi.fn(async () => null),
}));
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { env as workerEnv } from "cloudflare:workers";

const mocks = vi.hoisted(() => ({
	getSiteBySlug: vi.fn(),
	getSiteByAlias: vi.fn(),
	getBundle: vi.fn(),
	permit: vi.fn(),
	lookupOrg: vi.fn(),
	sweep: vi.fn(async () => 0),
}));

vi.mock("./cms-restore-permit-leases", () => ({
	sweepCmsRestorePermitLeases: mocks.sweep,
}));

vi.mock("@tedix/db/queries/cms-sites", () => ({
	getCmsSiteBySlug: mocks.getSiteBySlug,
	getCmsSiteByActiveWwwAlias: mocks.getSiteByAlias,
	getCmsSiteByHostname: vi.fn(),
}));
vi.mock("@tedix/db/queries/tenant-bundles", () => ({
	getActiveTenantBundle: mocks.getBundle,
	listActiveTenantBundles: vi.fn(),
}));
vi.mock("./tenant-restore-fence", async (importOriginal) => ({
	...(await importOriginal<typeof import("./tenant-restore-fence")>()),
	withCmsRestoreResponsePermit: mocks.permit,
}));

vi.mock("./public-proxy", async (importOriginal) => ({
	...(await importOriginal<typeof import("./public-proxy")>()),
	lookupOrg: mocks.lookupOrg,
}));

import cmsRuntime from "./index";
import { PUBLISHED_FALLBACK_ADMIN_PATH } from "./published-fallback";
import { pageCacheEntry, pageCacheKey } from "./tenant-page-cache";
import {
	PAGE_REVISION_HEADER,
	pageRevisionFingerprint,
} from "./native-page-cache";
import { publicRestorePermitEligible } from "./public-restore-permits";

beforeEach(() => {
	vi.clearAllMocks();
	mocks.getSiteBySlug.mockResolvedValue({
		id: "site-1",
		slug: "tedix-landing",
		restoreEpoch: 7,
	});
	mocks.getSiteByAlias.mockResolvedValue(null);
	mocks.getBundle.mockResolvedValue(null);
	mocks.permit.mockResolvedValue({ admitted: false });
});

it.each([
	["cms.tedix.dev", {}],
	["sites.example.com", { CMS_TENANT_HOST_SUFFIX: "sites.example.com" }],
])("serves health on %s without tenant lookup", async (hostname, settings) => {
	const response = await cmsRuntime.fetch(
		new Request(`https://${hostname}/health`),
		{ ...settings, GIT_SHA: "test-sha" } as never,
		{} as never,
	);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		service: "cms-runtime",
		deployedSha: "test-sha",
	});
	expect(mocks.getSiteBySlug).not.toHaveBeenCalled();
	expect(mocks.permit).not.toHaveBeenCalled();
});

describe("legacy marketing blog hostname", () => {
	it.each([
		["/", "/blog/"],
		["/posts", "/blog/"],
		["/posts/", "/blog/"],
		["/posts/example-post/?ref=source", "/blog/example-post?ref=source"],
		["/posts/example-post.md", "/blog/example-post.md"],
		["/blog/example-post/", "/blog/example-post"],
		["/tag/ai/", "/blog/tag/ai/"],
		["/rss.xml", "/rss.xml"],
		["/sitemap.xml", "/sitemap-posts.xml"],
		["/sitemap-posts.xml", "/sitemap-posts.xml"],
	])(
		"redirects GET and HEAD %s to %s before tenant lookup",
		async (source, target) => {
			for (const method of ["GET", "HEAD"]) {
				const response = await cmsRuntime.fetch(
					new Request(`https://blog.tedix.dev${source}`, { method }),
					{} as never,
					{} as never,
				);
				expect(response.status).toBe(301);
				expect(response.headers.get("Location")).toBe(
					`https://tedix.dev${target}`,
				);
				expect(response.body).toBeNull();
			}
			expect(mocks.getSiteByAlias).not.toHaveBeenCalled();
			expect(mocks.getSiteBySlug).not.toHaveBeenCalled();
			expect(mocks.permit).not.toHaveBeenCalled();
		},
	);

	it("uses the configured legacy hostname", async () => {
		const response = await cmsRuntime.fetch(
			new Request("https://blog.example.com/"),
			{ MARKETING_BLOG_HOST: "blog.example.com" } as never,
			{} as never,
		);
		expect(response.status).toBe(301);
		expect(response.headers.get("Location")).toBe("https://tedix.dev/blog/");
	});

	it("rejects writes even if the old host is listed as a marketing domain", async () => {
		const response = await cmsRuntime.fetch(
			new Request("https://blog.tedix.dev/api/contact", { method: "POST" }),
			{
				MARKETING_DOMAINS: "blog.tedix.dev",
				MARKETING_SITE_SLUG: "tedix-landing",
			} as never,
			{} as never,
		);
		expect(response.status).toBe(405);
		expect(response.headers.get("Allow")).toBe("GET, HEAD");
		expect(mocks.getSiteBySlug).not.toHaveBeenCalled();
	});
});

describe("early public restore gate", () => {
	it("overlaps fresh metadata reads and still refuses content behind a closed fence", async () => {
		let resolveSite!: (site: {
			id: string;
			slug: string;
			restoreEpoch: number;
		}) => void;
		let resolveBundle!: (bundle: null) => void;
		mocks.getSiteBySlug.mockReturnValue(
			new Promise((resolve) => {
				resolveSite = resolve;
			}),
		);
		mocks.getBundle.mockReturnValue(
			new Promise((resolve) => {
				resolveBundle = resolve;
			}),
		);
		const loader = vi.fn();
		const response = cmsRuntime.fetch(
			new Request("https://tenant.cms.tedix.dev/"),
			{
				PLATFORM_DB: {},
				ENVIRONMENT: "production",
				LOADER: { get: loader },
			} as never,
			{} as never,
		);
		await vi.waitFor(() => {
			expect(mocks.getSiteBySlug).toHaveBeenCalledTimes(1);
			expect(mocks.getBundle).toHaveBeenCalledTimes(1);
		});
		expect(mocks.permit).not.toHaveBeenCalled();
		resolveSite({ id: "site-1", slug: "tenant", restoreEpoch: 7 });
		resolveBundle(null);
		expect((await response).status).toBe(503);
		expect(mocks.permit).toHaveBeenCalledTimes(1);
		expect(loader).not.toHaveBeenCalled();
	});

	it.each([
		"/",
		"/.well-known/security.txt",
		"/_astro/site.js",
		"/_image?href=%2Fhero.png",
		"/_tedix/internal/unrecognized",
	])("checks the exact site before public path %s", async (path) => {
		const response = await cmsRuntime.fetch(
			new Request(`https://tedix.dev${path}`),
			{
				PLATFORM_DB: {},
				MARKETING_DOMAINS: "tedix.dev",
				MARKETING_SITE_SLUG: "tedix-landing",
			} as never,
			{} as never,
		);
		expect(response.status).toBe(503);
		expect(mocks.permit).toHaveBeenCalledWith(
			expect.anything(),
			{ siteId: "site-1", slug: "tedix-landing", restoreEpoch: 7 },
			expect.any(Function),
			expect.objectContaining({
				enter: expect.any(Function),
				leave: expect.any(Function),
			}),
			publicRestorePermitEligible(new Request(`https://tedix.dev${path}`))
				? expect.objectContaining({
						enter: expect.any(Function),
						leave: expect.any(Function),
					})
				: undefined,
			publicRestorePermitEligible(new Request(`https://tedix.dev${path}`))
				? expect.any(Function)
				: undefined,
		);
	});

	it("serves WebMCP without a restore permit and never falls through to the tenant", async () => {
		const env = {
			PLATFORM_DB: {},
			MARKETING_DOMAINS: "tedix.dev",
			MARKETING_SITE_SLUG: "tedix-landing",
			CF_ACCOUNT_ID: "test-account",
			CLOUDFLARE_R2_API_TOKEN: "test-token",
			WEBMCP_RATE_LIMITER: { limit: async () => ({ success: true }) },
			LOADER: { get: vi.fn() },
		} as never;
		mocks.lookupOrg.mockResolvedValue({
			siteId: "site-1",
			slug: "tedix-landing",
			publicSiteUrl: "https://tedix.dev",
			publicPathPrefix: null,
			webMcpToolPacks: ["site-search"],
		});
		const mcp = await cmsRuntime.fetch(
			new Request("https://tedix.dev/_tedix/webmcp/mcp", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			}),
			env,
			{ waitUntil: vi.fn() } as never,
		);
		expect(mcp.headers.get("content-type")).toContain("application/json");
		const unmatched = await cmsRuntime.fetch(
			new Request("https://tedix.dev/other/_tedix/webmcp/mcp", {
				method: "POST",
			}),
			env,
			{ waitUntil: vi.fn() } as never,
		);
		expect(unmatched.status).toBe(404);
		expect(mocks.permit).not.toHaveBeenCalled();
		expect(
			(env as { LOADER: { get: unknown } }).LOADER.get,
		).not.toHaveBeenCalled();
	});

	it("serves warm campaign requests and falls through if admission closes", async () => {
		{
			const url = new URL("https://marketing-warm.example/warm-cache-proof/");
			const request = new Request(url);
			const slug = "marketing-warm";
			const identity = { siteId: "site-cache-proof", slug, restoreEpoch: 7 };
			const env = {
				PLATFORM_DB: {},
				MARKETING_DOMAINS: url.hostname,
				MARKETING_SITE_SLUG: slug,
				CF_ACCOUNT_ID: "test-account",
				CLOUDFLARE_R2_API_TOKEN: "test-token",
			} as never;
			const ctx = { waitUntil: vi.fn() } as never;
			mocks.getSiteBySlug.mockResolvedValue({
				id: identity.siteId,
				...identity,
			});
			mocks.getBundle.mockResolvedValue({ version: 1, etag: "bundle-1" });
			mocks.lookupOrg.mockResolvedValue({
				siteId: identity.siteId,
				slug,
				templateSlug: "marketing",
				publicSiteUrl: url.origin,
				publicPathPrefix: null,
				webMcpToolPacks: [],
			});
			mocks.permit.mockImplementation(async (_db, _identity, run) => ({
				admitted: true,
				value: await run(),
			}));
			const key = await pageCacheKey(
				request,
				url,
				{
					...identity,
					bundleVersion: 1,
					bundleEtag: "bundle-1",
					contentRevision: "0",
				},
				"marketing",
			);
			const cache = (caches as unknown as { default: Cache }).default;
			await cache.put(
				key,
				pageCacheEntry(
					new Response(
						'<html><head></head><body><section data-native-lead-attribution="{}">cached page</section></body></html>',
						{
							headers: {
								"Content-Type": "text/html",
								[PAGE_REVISION_HEADER]: pageRevisionFingerprint(
									new Headers(),
									{},
								),
							},
						},
					),
					{ freshSeconds: 1800, staleSeconds: 0 },
					Date.now(),
				),
			);

			try {
				const first = await cmsRuntime.fetch(request, env, ctx);
				expect(first.headers.get("X-Tedix-Page-Cache")).toBe("HIT");
				expect(mocks.getSiteBySlug).toHaveBeenCalledOnce();

				const tracked = new Request(`${url}?utm_source=test%22%26`);
				const warm = await cmsRuntime.fetch(tracked, env, ctx);
				expect(warm.headers.get("X-Tedix-Page-Cache")).toBe("HIT");
				expect(await warm.text()).toContain(String.raw`test\&quot;&amp;`);
				expect(mocks.getSiteBySlug).toHaveBeenCalledOnce();
				expect(mocks.getBundle).toHaveBeenCalledOnce();
				expect(mocks.sweep).toHaveBeenCalledOnce();

				mocks.getSiteBySlug.mockClear();
				mocks.permit.mockResolvedValue({ admitted: false });
				const closed = await cmsRuntime.fetch(tracked, env, ctx);
				expect(closed.status).toBe(503);
				expect(await closed.text()).not.toContain("cached page");
				expect(mocks.getSiteBySlug).toHaveBeenCalledOnce();
			} finally {
				await cache.delete(key);
			}
		}
	});

	it("fails closed if the marketing site identity is unavailable", async () => {
		mocks.getSiteBySlug.mockResolvedValue(null);
		const response = await cmsRuntime.fetch(
			new Request("https://tedix.dev/"),
			{
				PLATFORM_DB: {},
				MARKETING_DOMAINS: "tedix.dev",
				MARKETING_SITE_SLUG: "tedix-landing",
			} as never,
			{} as never,
		);
		expect(response.status).toBe(503);
		expect(mocks.permit).not.toHaveBeenCalled();
	});

	it("answers 404, not a restore message, for an unclaimed platform subdomain", async () => {
		mocks.getSiteBySlug.mockResolvedValue(null);
		const response = await cmsRuntime.fetch(
			new Request("https://no-such-site.cms.tedix.dev/"),
			{ PLATFORM_DB: {}, ENVIRONMENT: "production" } as never,
			{} as never,
		);
		expect(response.status).toBe(404);
		expect(await response.text()).toBe("CMS site not found");
		expect(mocks.permit).not.toHaveBeenCalled();
	});

	it("passes the marketing slug through the admitted public route", async () => {
		mocks.permit.mockImplementation(async (_db, _identity, run) => ({
			admitted: true,
			value: await run(),
		}));
		const response = await cmsRuntime.fetch(
			new Request("https://tedix.dev/"),
			{
				PLATFORM_DB: {},
				MARKETING_DOMAINS: "tedix.dev",
				MARKETING_SITE_SLUG: "tedix-landing",
			} as never,
			{} as never,
		);
		expect(response.status).toBe(503);
		expect(await response.text()).toContain("missing CF_ACCOUNT_ID");
	});
});

describe("published outage fallback", () => {
	it("serves the last good anonymous page when D1 routing fails, but never an invalidated page", async () => {
		const slug = `fallback-${crypto.randomUUID()}`;
		const request = new Request(`https://${slug}.cms.tedix.dev/`);
		const env = {
			DB_DO: (workerEnv as unknown as { DB_DO: DurableObjectNamespace }).DB_DO,
			PLATFORM_DB: {},
			ENVIRONMENT: "production",
			CMS_INTERNAL_AUTH_TOKEN: "test-fallback-control",
		} as never;
		const tasks: Promise<unknown>[] = [];
		const ctx = {
			waitUntil: (task: Promise<unknown>) => tasks.push(task),
		} as never;
		mocks.getSiteBySlug.mockResolvedValue({
			id: "fallback-site",
			slug,
			restoreEpoch: 0,
		});
		mocks.permit.mockResolvedValue({
			admitted: true,
			value: new Response("last published build", {
				headers: {
					"Content-Type": "text/html",
					"Cache-Control": "public, max-age=0, must-revalidate",
				},
			}),
		});
		expect((await cmsRuntime.fetch(request, env, ctx)).status).toBe(200);
		await Promise.all(tasks);
		mocks.getSiteByAlias.mockRejectedValue(
			new Error(`Failed query: ${"selected-column ".repeat(40)}`, {
				cause: new Error("D1 DB is overloaded. Too many resources consumed"),
			}),
		);
		const response = await cmsRuntime.fetch(request, env, ctx);
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Tedix-Page-Cache")).toBe("OUTAGE");
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(await response.text()).toBe("last published build");
		expect(mocks.permit).toHaveBeenCalledTimes(1);
		const head = await cmsRuntime.fetch(
			new Request(request, { method: "HEAD" }),
			env,
			ctx,
		);
		expect(head.status).toBe(200);
		expect(head.body).toBeNull();
		const control = (authorized: boolean) =>
			cmsRuntime.fetch(
				new Request(`https://cms.internal${PUBLISHED_FALLBACK_ADMIN_PATH}`, {
					method: "POST",
					headers: authorized
						? { Authorization: "Bearer test-fallback-control" }
						: {},
					body: JSON.stringify({ slug, action: "block", token: "lifecycle" }),
				}),
				env,
				ctx,
			);
		expect((await control(false)).status).toBe(401);
		expect((await cmsRuntime.fetch(request, env, ctx)).status).toBe(200);
		expect((await control(true)).status).toBe(200);
		const unavailable = await cmsRuntime.fetch(request, env, ctx);
		expect(unavailable.status).toBe(503);
	});
});
