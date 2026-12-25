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
}));

vi.mock("./cms-restore-permit-leases", () => ({
	sweepCmsRestorePermitLeases: async () => 0,
}));

vi.mock("@tedix/db/queries/cms-sites/records", () => ({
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

vi.mock("./cms-org-info", () => ({
	lookupOrg: mocks.lookupOrg,
}));

import { createExecutionContext } from "cloudflare:test";
import cmsRuntime from "./index";
import { testCoreStore } from "./test-core-store";
import { PUBLISHED_FALLBACK_ADMIN_PATH } from "./published-fallback";
import { pageCacheEntry, pageCacheKey } from "./tenant-page-cache";
import {
	PAGE_REVISION_HEADER,
	pageRevisionFingerprint,
} from "./native-page-cache";

const marketingEnv = {
	PLATFORM_DB: {},
	MARKETING_DOMAINS: "tedix.dev",
	MARKETING_SITE_SLUG: "tedix-landing",
};

function fetchRuntime(
	request: Request,
	env: object = {},
	ctx: object = createExecutionContext(),
) {
	return cmsRuntime.fetch(
		request,
		{ ...testCoreStore, ...env } as never,
		ctx as never,
	);
}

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
	const response = await fetchRuntime(
		new Request(`https://${hostname}/health`),
		{ ...settings, GIT_SHA: "test-sha" },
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
		["HEAD", "/posts/", "/blog/"],
		["GET", "/posts/example-post/?ref=source", "/blog/example-post?ref=source"],
		["GET", "/posts/example-post.md", "/blog/example-post.md"],
		["GET", "/blog/example-post/", "/blog/example-post"],
		["GET", "/tag/ai/", "/blog/tag/ai/"],
		["GET", "/rss.xml", "/rss.xml"],
		["GET", "/robots.txt?ref=a%2Fb", "/robots.txt?ref=a%2Fb"],
		["GET", "/sitemap.xml", "/sitemap-posts.xml"],
	])(
		"redirects %s %s to %s before tenant lookup",
		async (method, source, target) => {
			const response = await fetchRuntime(
				new Request(`https://blog.tedix.dev${source}`, { method }),
			);
			expect(response.status).toBe(301);
			expect(response.headers.get("Location")).toBe(
				`https://tedix.dev${target}`,
			);
			expect(response.body).toBeNull();
			expect(mocks.getSiteByAlias).not.toHaveBeenCalled();
			expect(mocks.getSiteBySlug).not.toHaveBeenCalled();
		},
	);

	it("uses the configured legacy hostname", async () => {
		const response = await fetchRuntime(
			new Request("https://blog.example.com/"),
			{ MARKETING_BLOG_HOST: "blog.example.com" },
		);
		expect(response.status).toBe(301);
		expect(response.headers.get("Location")).toBe("https://tedix.dev/blog/");
	});

	it("rejects writes even if the old host is listed as a marketing domain", async () => {
		const response = await fetchRuntime(
			new Request("https://blog.tedix.dev/api/contact", { method: "POST" }),
			{ ...marketingEnv, MARKETING_DOMAINS: "blog.tedix.dev" },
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
		const response = fetchRuntime(
			new Request("https://tenant.cms.tedix.dev/"),
			{
				PLATFORM_DB: {},
				ENVIRONMENT: "production",
				LOADER: { get: loader },
			},
		);
		await vi.waitFor(() => {
			expect(mocks.getSiteBySlug).toHaveBeenCalled();
			expect(mocks.getBundle).toHaveBeenCalled();
		});
		expect(mocks.permit).not.toHaveBeenCalled();
		resolveSite({ id: "site-1", slug: "tenant", restoreEpoch: 7 });
		resolveBundle(null);
		expect((await response).status).toBe(503);
		expect(loader).not.toHaveBeenCalled();
	});

	it.each([
		["GET", "/", true],
		["HEAD", "/.well-known/security.txt", true],
		["GET", "/_astro/site.js", true],
		["GET", "/_image?href=%2Fhero.png", true],
		["GET", "/_tedix/internal/unrecognized", true],
		["POST", "/api/contact", false],
	])(
		"checks the exact site before %s %s",
		async (method, path, sharesAdmission) => {
			const response = await fetchRuntime(
				new Request(`https://tedix.dev${path}`, { method }),
				marketingEnv,
			);
			expect(response.status).toBe(503);
			expect(mocks.permit).toHaveBeenCalledOnce();
			const [, identity, , , , sharedQueries] = mocks.permit.mock.calls[0]!;
			expect(identity).toEqual({
				siteId: "site-1",
				slug: "tedix-landing",
				restoreEpoch: 7,
			});
			expect(sharedQueries !== undefined).toBe(sharesAdmission);
		},
	);

	it("serves WebMCP without a restore permit and never falls through to the tenant", async () => {
		const loader = vi.fn();
		const env = {
			...marketingEnv,
			CF_ACCOUNT_ID: "test-account",
			CLOUDFLARE_R2_API_TOKEN: "test-token",
			WEBMCP_RATE_LIMITER: { limit: async () => ({ success: true }) },
			LOADER: { get: loader },
		};
		const ctx = { waitUntil: vi.fn() };
		mocks.lookupOrg.mockResolvedValue({
			siteId: "site-1",
			slug: "tedix-landing",
			publicSiteUrl: "https://tedix.dev",
			publicPathPrefix: null,
			webMcpToolPacks: ["site-search"],
		});
		const mcp = await fetchRuntime(
			new Request("https://tedix.dev/_tedix/webmcp/mcp", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			}),
			env,
			ctx,
		);
		expect(mcp.headers.get("content-type")).toContain("application/json");
		const unmatched = await fetchRuntime(
			new Request("https://tedix.dev/other/_tedix/webmcp/mcp", {
				method: "POST",
			}),
			env,
			ctx,
		);
		expect(unmatched.status).toBe(404);
		expect(mocks.permit).not.toHaveBeenCalled();
		expect(loader).not.toHaveBeenCalled();
	});

	it("serves warm campaign requests and falls through if admission closes", async () => {
		const url = new URL("https://marketing-warm.example/warm-cache-proof/");
		const request = new Request(url);
		const slug = "marketing-warm";
		const identity = { siteId: "site-cache-proof", slug, restoreEpoch: 7 };
		const env = {
			...marketingEnv,
			MARKETING_DOMAINS: url.hostname,
			MARKETING_SITE_SLUG: slug,
			CF_ACCOUNT_ID: "test-account",
			CLOUDFLARE_R2_API_TOKEN: "test-token",
		};
		const ctx = { waitUntil: vi.fn() };
		mocks.getSiteBySlug.mockResolvedValue({ id: identity.siteId, ...identity });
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
			await fetchRuntime(request, env, ctx);
			mocks.getSiteBySlug.mockClear();
			mocks.getBundle.mockClear();

			const tracked = new Request(`${url}?utm_source=test%22%26`);
			const warm = await fetchRuntime(tracked, env, ctx);
			expect(warm.headers.get("X-Tedix-Page-Cache")).toBe("HIT");
			expect(await warm.text()).toContain(String.raw`test\&quot;&amp;`);
			expect(mocks.getSiteBySlug).not.toHaveBeenCalled();
			expect(mocks.getBundle).not.toHaveBeenCalled();

			mocks.permit.mockResolvedValue({ admitted: false });
			const closed = await fetchRuntime(tracked, env, ctx);
			expect(closed.status).toBe(503);
			expect(await closed.text()).not.toContain("cached page");
			expect(mocks.getSiteBySlug).toHaveBeenCalled();
		} finally {
			await cache.delete(key);
		}
	});

	it.each([
		["https://tedix.dev/", marketingEnv, 503],
		[
			"https://no-such-site.cms.tedix.dev/",
			{ PLATFORM_DB: {}, ENVIRONMENT: "production" },
			404,
		],
	])("handles a missing site at %s", async (url, env, status) => {
		mocks.getSiteBySlug.mockResolvedValue(null);
		const response = await fetchRuntime(new Request(url), env);
		expect(response.status).toBe(status);
		expect(mocks.permit).not.toHaveBeenCalled();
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
		};
		const tasks: Promise<unknown>[] = [];
		const ctx = {
			waitUntil: (task: Promise<unknown>) => tasks.push(task),
		};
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
		await fetchRuntime(request, env, ctx);
		await Promise.all(tasks);
		mocks.getSiteByAlias.mockRejectedValue(
			new Error(`Failed query: ${"selected-column ".repeat(40)}`, {
				cause: new Error("D1 DB is overloaded. Too many resources consumed"),
			}),
		);
		const response = await fetchRuntime(request, env, ctx);
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Tedix-Page-Cache")).toBe("OUTAGE");
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(await response.text()).toBe("last published build");
		expect(mocks.permit).toHaveBeenCalledTimes(1);
		const head = await fetchRuntime(
			new Request(request, { method: "HEAD" }),
			env,
			ctx,
		);
		expect(head.status).toBe(200);
		expect(head.body).toBeNull();
		const control = (authorized: boolean) =>
			fetchRuntime(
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
		expect((await fetchRuntime(request, env, ctx)).status).toBe(200);
		expect((await control(true)).status).toBe(200);
		const unavailable = await fetchRuntime(request, env, ctx);
		expect(unavailable.status).toBe(503);
	});
});
