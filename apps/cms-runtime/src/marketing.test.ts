import { env as workerEnv } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { SiteRoutingDefinitionSchema } from "@tedix/api-contract/schemas/site-routing";
import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { EmDashDB } from "./emdash-db";
const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	getBySlug: vi.fn(),
	create: vi.fn(),
	routing: vi.fn(),
}));
vi.mock("./marketing-api", () => ({
	getCatalogClient: () => ({ catalog: mocks }),
	getOrganizationServiceClient: () => ({ workItems: { create: mocks.create } }),
}));
vi.mock("@tedix/db/queries/site-routing", () => ({
	getSiteRoutingPolicy: mocks.routing,
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: vi.fn(() => ({})) }));
import { marketingResponse } from "./marketing";
import type { MarketingEnv } from "./marketing-env";
import { patchReverseProxyHtml } from "./public-proxy-rewrite";
import { tenantMediaKeyFromHref } from "./tenant-media";
const landingOrigin = "https://landing.tedix.dev";
const tenantOrigin = "https://tedix-landing.cms.tedix.dev";
const otherTenantOrigin = "https://customer.cms.tedix.dev";
const legacyOrigin = "https://old.example";
const retainedIcon = "https://new.example/retained/icon.ico";
const env = {
	MARKETING_DOMAINS: new URL(landingOrigin).hostname,
	CLI_DOWNLOAD_HOST: "downloads.tedix.dev",
} as MarketingEnv;
const tenantEnv = { ...env, MARKETING_SITE_SLUG: "tedix-landing" };

function request(path: string, requestEnv = env, init?: RequestInit) {
	return marketingResponse(
		new Request(new URL(path, landingOrigin), init),
		requestEnv,
	);
}

function expectRedirect(
	response: Response | null,
	status: number,
	location: string,
) {
	expect(response?.status).toBe(status);
	expect(response?.headers.get("Location")).toBe(location);
}

const routing = {
	version: 1,
	legacyBlogs: [
		{
			sourceHost: "old.example",
			targetOrigin: "https://new.example",
			indexPath: "/journal",
			feedPath: "/rss.xml",
			postTargets: { article: "article", retired: "article" },
			mediaTargets: {
				"/_emdash/api/media/file/old.png": "/_emdash/api/media/file/new.png",
				"/_emdash/api/media/file/icon.ico": "/retained/icon.ico",
			},
		},
	],
	retainedMedia: [
		{
			host: "new.example",
			path: "/retained/icon.ico",
			key: "retired-media/sample/icon.ico",
			sha256:
				"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
			contentType: "image/x-icon",
		},
	],
};
beforeEach(() => {
	vi.clearAllMocks();
	mocks.routing.mockResolvedValue(routing);
});
describe("path-mounted CMS image variants", () => {
	it("prefixes generated image URLs without rewriting other hosts or double-prefixing", () => {
		const html =
			'<img src="/_image?href=%2F_emdash%2Fapi%2Fmedia%2Ffile%2Fa.jpg&w=640" srcset="/_image?href=a&w=640 640w, /_image?href=a&w=1280 1280w"><a href="https://www.example.com/_image?href=a">image</a><img src="https://other.example/_image?href=a"><img src="/journal/_image?href=a">';
		const patched = patchReverseProxyHtml(html, {
			publicPathPrefix: "/journal",
			publicSiteUrl: "https://www.example.com",
		} as never);
		expect(patched).toContain('src="/journal/_image?href=');
		expect(patched).toContain(", /journal/_image?href=a&w=1280");
		expect(patched).toContain('href="https://www.example.com/journal/_image?');
		expect(patched).toContain('src="https://other.example/_image?');
		expect(patched).not.toContain("/journal/journal/_image");
	});
	it("accepts only the resolved tenant prefix and safe media keys", () => {
		expect(
			tenantMediaKeyFromHref(
				"https://www.example.com/journal/_emdash/api/media/file/a.jpg",
				"/journal",
			),
		).toBe("a.jpg");
		expect(
			tenantMediaKeyFromHref(
				"https://www.example.com/other/_emdash/api/media/file/a.jpg",
				"/journal",
			),
		).toBeNull();
		expect(
			tenantMediaKeyFromHref(
				"/journal/_emdash/api/media/file/../a.jpg",
				"/journal",
			),
		).toBeNull();
	});
});
describe("public marketing adapters", () => {
	it("shows the current desktop files and excludes staged releases from history", async () => {
		const releases = {
			"desktop/latest.json": { version: "0.2.10" },
			"desktop/nightly/latest.json": { version: "0.2.11-nightly.20261130.1" },
			"desktop/nightly/releases/0.2.11-nightly.20261130.1/manifest.json": {
				version: "0.2.11-nightly.20261130.1",
				assets: [
					{ name: "Tedix-Nightly-0.2.11-nightly.20261130.1-darwin-arm64.dmg" },
				],
			},

			"latest.json": { version: "0.3.3" },
			"desktop/releases/0.2.10/manifest.json": {
				version: "0.2.10",
				assets: [
					{ name: "Tedix-0.2.10-darwin-arm64.zip" },
					{ name: "Tedix-0.2.10-darwin-arm64.dmg" },
					{ name: "Tedix-0.2.10-darwin-x64.dmg" },
				],
			},
			"desktop/releases/0.2.2/manifest.json": {
				version: "0.2.2",
				assets: [{ name: "Tedix-0.2.2-darwin-arm64.zip" }],
			},
			"desktop/releases/0.2.11/manifest.json": {
				version: "0.2.11",
				assets: [{ name: "Tedix-0.2.11-darwin-arm64.dmg" }],
			},
		};
		const pageEnv = {
			...env,
			CLI_RELEASES: {
				get: async (key: keyof typeof releases) =>
					releases[key] ? { json: async () => releases[key] } : null,
				list: async () => ({
					truncated: false,
					delimitedPrefixes: ["0.2.2", "0.2.11", "0.2.10"].map(
						(version) => `desktop/releases/${version}/`,
					),
				}),
			} as unknown as R2Bucket,
		};
		const download = await request("https://tedix.dev/download/", pageEnv);
		const html = await download?.text();
		expect(html).toContain("Tedix-0.2.10-darwin-arm64.dmg");
		expect(html).toContain("Tedix-0.2.10-darwin-x64.dmg");
		expect(html).toContain("0.3.3");
		expect(html).not.toContain("Tedix-0.2.10-darwin-arm64.zip");
		expect(html).toContain("/download/?channel=nightly");
		expect(html).not.toContain("Tedix-Nightly-0.2.11");
		const nightly = await request(
			"https://tedix.dev/download/?channel=nightly",
			pageEnv,
		);
		const nightlyHtml = await nightly?.text();
		expect(nightlyHtml).toContain(
			"/desktop/nightly/releases/0.2.11-nightly.20261130.1/Tedix-Nightly-0.2.11-nightly.20261130.1-darwin-arm64.dmg",
		);
		expect(nightlyHtml).not.toContain("Tedix-0.2.10-darwin-arm64.dmg");
		const history = await request("https://tedix.dev/releases/", pageEnv);
		const historyHtml = (await history?.text()) ?? "";
		expect(historyHtml).toContain("Tedix-0.2.2-darwin-arm64.zip");
		expect(historyHtml).not.toContain("0.2.11");
		expect(historyHtml.indexOf("Desktop 0.2.10")).toBeLessThan(
			historyHtml.indexOf("Desktop 0.2.2"),
		);
	});
	it("serves an RFC 9116 security.txt on marketing hosts", async () => {
		const r = await request("/.well-known/security.txt");
		expect(r?.status).toBe(200);
		expect(r?.headers.get("Content-Type")).toMatch(/^text\/plain/);
		expect(r?.headers.get("Cache-Control")).toBe("public, max-age=86400");
		expect(await r?.text()).toContain("Contact: mailto:security@tedix.dev");
	});
	it("redirects /health and answers /health/ with the deployed sha", async () => {
		expectRedirect(await request("/health"), 308, `${landingOrigin}/health/`);
		const tenantHealth = await request(`${tenantOrigin}/health/`, {
			...tenantEnv,
			GIT_SHA: "abc123",
		});
		expect(tenantHealth?.status).toBe(200);
		expect(await tenantHealth?.json()).toEqual({
			status: "ok",
			deployedSha: "abc123",
			runtimePermitOwnerId: expect.stringMatching(/^[0-9a-f]{40}$/),
		});
		const staged = await request(`${tenantOrigin}/health?probe=1`, tenantEnv, {
			method: "HEAD",
			headers: { "X-Tedix-Public-Host": "landing.tedix.dev" },
		});
		expectRedirect(staged, 308, `${landingOrigin}/health/?probe=1`);
	});

	it.each([
		[`${otherTenantOrigin}/health`, "GET"],
		[`${otherTenantOrigin}/api/catalog/apps`, "GET"],
		[`${otherTenantOrigin}/api/contact`, "POST"],
		[`${tenantOrigin}/waitlist`, "GET"],
		[`${tenantOrigin}/api/contact/other`, "POST"],
	])("leaves %s to tenant routing", async (url, method) => {
		expect(await request(url, tenantEnv, { method })).toBeNull();
		expect(mocks.list).not.toHaveBeenCalled();
		expect(mocks.create).not.toHaveBeenCalled();
	});
	it("rejects invalid contact requests on the marketing tenant before writing", async () => {
		const response = await request(
			`${tenantOrigin}/api/contact///`,
			tenantEnv,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: "{}",
			},
		);
		expect(response?.status).toBe(400);
		expect(mocks.create).not.toHaveBeenCalled();
	});
	it("bounds catalog reads on the marketing tenant", async () => {
		mocks.list.mockResolvedValue({ apps: [], total: 0 });
		const response = await request(
			`${tenantOrigin}/api/catalog/apps/?search=slack&limit=10000&offset=-2&sortBy=evil`,
			tenantEnv,
		);
		expect(response?.status).toBe(200);
		expect(mocks.list).toHaveBeenCalledWith(
			expect.objectContaining({
				search: "slack",
				limit: 200,
				offset: 0,
				sortBy: undefined,
			}),
		);
	});
	it("does not expose arbitrary RPC methods", async () => {
		expect((await request("/api/catalog/delete"))?.status).toBe(404);
	});
	it("restores the search browser TTL on edge hits without another catalog read", async () => {
		const stored = new Map<string, Response>();
		vi.stubGlobal("caches", {
			default: {
				put: async (key: string, response: Response) => {
					stored.set(key, response);
				},
				match: async (key: string) => {
					const response = stored.get(key)?.clone();
					if (response) {
						response.headers.set("Cache-Control", "public, max-age=14400");
						response.headers.set("Age", "4");
					}
					return response;
				},
			},
		});
		try {
			mocks.list.mockResolvedValue({ apps: [], total: 0 });
			const path = "/api/catalog/apps/?search=slack";
			const first = await request(path);
			const repeated = await request(path);
			expect(first?.headers.get("Cache-Control")).toBe("public, max-age=60");
			expect(repeated?.headers.get("Cache-Control")).toBe("public, max-age=60");
			expect(repeated?.headers.get("Age")).toBe("4");
			expect(await repeated?.json()).toEqual({ apps: [], total: 0 });
			expect(
				stored.get(`${landingOrigin}${path}`)?.headers.get("Cache-Control"),
			).toBe("public, max-age=60");
			expect(mocks.list).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it("serves concurrent and consecutive catalog reads across independent workerd request contexts", async () => {
		const namespace = (
			workerEnv as unknown as { DB_DO: DurableObjectNamespace<EmDashDB> }
		).DB_DO;
		let release: (value: unknown) => void = () => undefined;
		mocks.getBySlug.mockReturnValue(
			new Promise((resolve) => {
				release = resolve;
			}),
		);
		const readInNewContext = () =>
			runInDurableObject(namespace.get(namespace.newUniqueId()), async () => {
				const res = await request("/api/catalog/app?slug=speakcad");
				return { status: res?.status, body: await res?.json() };
			});
		const first = readInNewContext();
		const second = readInNewContext();
		await new Promise((resolve) => setTimeout(resolve, 0));
		release({ slug: "speakcad", name: "SpeakCAD" });
		const [a, b] = await Promise.all([first, second]);
		expect(a).toEqual({
			status: 200,
			body: { slug: "speakcad", name: "SpeakCAD" },
		});
		expect(b).toEqual(a);
		expect(await readInNewContext()).toEqual(a);
		expect(mocks.getBySlug).toHaveBeenCalledTimes(1);
	});
	it("refuses a visitor's searches past the rate limit without reading D1", async () => {
		const limit = vi.fn(async () => ({ success: false }));
		const response = await request(
			"/api/catalog/apps/?search=butter",
			{
				...env,
				CATALOG_SEARCH_RATE_LIMITER: { limit } as unknown as RateLimit,
			},
			{ headers: { "cf-connecting-ip": "203.0.113.7" } },
		);
		expect(response?.status).toBe(429);
		expect(limit).toHaveBeenCalledWith({ key: "203.0.113.7" });
		expect(mocks.list).not.toHaveBeenCalled();
	});
	it("keeps missing app URLs as honest 404s", async () => {
		mocks.getBySlug.mockRejectedValue({ code: "NOT_FOUND" });
		expect((await request("/api/catalog/app?slug=missing"))?.status).toBe(404);
	});
	it("returns retryable failure when catalog is unavailable", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			mocks.list.mockRejectedValue(
				new Error("buyer@example.com", {
					cause: new TypeError("private request body"),
				}),
			);
			expect((await request("/api/catalog/apps"))?.status).toBe(503);
			expect(log).toHaveBeenCalledWith(
				expect.objectContaining({ event: "cms.marketing_catalog_unavailable" }),
			);
			expect(JSON.stringify(log.mock.calls)).not.toContain("buyer@example.com");
			expect(JSON.stringify(log.mock.calls)).not.toContain(
				"private request body",
			);
		} finally {
			log.mockRestore();
		}
	});
	it("serves deferred public tool details without the rest of the app payload", async () => {
		const tools = [{ id: "tool-example", inputSchema: { type: "object" } }];
		mocks.getBySlug.mockResolvedValue({ tools, name: "Example" });
		const response = await request("/api/catalog/tools.json?slug=example");
		expect(response?.status).toBe(200);
		expect(await response?.json()).toEqual(tools);
	});
	it("keeps contact fallbacks while logging failures without intake data", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			mocks.create.mockRejectedValue(new Error("buyer@example.com"));
			const requestEnv = {
				...env,
				SESSION: {
					get: vi.fn().mockRejectedValue(new Error("rate-limit token")),
				},
				TEDIX_MARKETING_ORG_ID: "org-1",
				TEDIX_CMO_TEDI_ID: "cmo-1",
				TEDIX_DEMAND_OBJECTIVE_ID: "objective-1",
				TEDIX_DEMAND_PROJECT_ID: "project-1",
				TEDIX_DEMAND_INTAKE_PARENT_ID: "parent-1",
			} as unknown as MarketingEnv;
			const response = await request("/api/contact", requestEnv, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					email: "buyer@example.com",
					process: "Reconcile weekly supplier exceptions",
					currentOwner: "Operations lead",
					systems: "Email, ERP",
					consent: true,
					website: "",
				}),
			});
			expect(response?.status).toBe(502);
			expect(mocks.create).toHaveBeenCalledOnce();
			expect(log.mock.calls.map(([entry]) => entry.event)).toEqual([
				"cms.marketing_rate_limit_storage_failed",
				"cms.marketing_work_item_capture_failed",
			]);
			expect(JSON.stringify(log.mock.calls)).not.toContain("buyer@example.com");
			expect(JSON.stringify(log.mock.calls)).not.toContain("rate-limit token");
		} finally {
			log.mockRestore();
		}
	});
	it.each([
		["/waitlist/?ref=a", "https://os.tedix.dev/?ref=a", 308],
		["/eurolabs/?ref=a", "https://landing.tedix.dev/EuroLabs/?ref=a", 301],
		["/tedixpay-demo/", "https://landing.tedix.dev/tedixpay/", 301],
		["/docs", "https://docs.tedix.dev/", 301],
		["/docs/getting-started/", "https://docs.tedix.dev/getting-started", 301],
		["/install", "https://downloads.tedix.dev/install.sh", 302],
		["/posts/", "https://tedix.dev/blog/", 301],
		["/posts/hello/?x=1", "https://landing.tedix.dev/blog/hello?x=1", 301],
	])("preserves %s redirects", async (path, target, status) => {
		expectRedirect(await request(path), status, target);
	});
	it.each([
		["/posts/article/", "/journal/article", "POST"],
		["/posts/retired?source=old", "/journal/article", "GET"],
		["/posts/unknown/", "/journal", "GET"],
		["/posts/toString", "/journal", "GET"],
		["/category/sample/", "/journal", "GET"],
		["/", "/journal", "GET"],
		["/rss.xml?source=old", "/rss.xml", "GET"],
		[
			"/_emdash/api/media/file/old.png?download=1",
			"/_emdash/api/media/file/new.png",
			"GET",
		],
		["/_emdash/api/media/file/icon.ico", "/retained/icon.ico", "HEAD"],
	])(
		"redirects configured legacy path %s to %s for %s",
		async (path, target, method) => {
			expectRedirect(
				await request(`${legacyOrigin}${path}`, env, { method }),
				301,
				`https://new.example${target}`,
			);
		},
	);
	it.each([
		["/_emdash/admin/", "GET"],
		["/_emdash/api/media/file/unlisted.png", "GET"],
		["/_emdash/api/media/file/old.png", "POST"],
	])("leaves excluded legacy path %s alone for %s", async (path, method) => {
		expect(await request(`${legacyOrigin}${path}`, env, { method })).toBeNull();
	});
	it("does not invent routing when the installation policy is absent", async () => {
		mocks.routing.mockResolvedValue(null);
		expect(await request(`${legacyOrigin}/posts/article`)).toBeNull();
		expect(await request(retainedIcon)).toBeNull();
	});
	it("fails closed when retained bytes are missing or altered", async () => {
		const get = vi
			.fn()
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({
				arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
			});
		const retainedEnv = {
			...env,
			TENANT_BUNDLES: { get } as unknown as R2Bucket,
		};
		expect((await request(retainedIcon, retainedEnv))?.status).toBe(503);
		expect((await request(retainedIcon, retainedEnv))?.status).toBe(503);
		expect(get).toHaveBeenCalledWith("retired-media/sample/icon.ico");
	});
	it.each([
		["GET", "abc"],
		["HEAD", ""],
	])("serves verified retained media for %s", async (method, body) => {
		const get = vi.fn().mockResolvedValue({
			arrayBuffer: async () => new TextEncoder().encode("abc").buffer,
		});
		const response = await request(
			retainedIcon,
			{ ...env, TENANT_BUNDLES: { get } as unknown as R2Bucket },
			{ method },
		);
		expect(response?.status).toBe(200);
		expect(response?.headers.get("Content-Length")).toBe("3");
		expect(response?.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(await response?.text()).toBe(body);
	});
	it("rejects unsupported retained-media methods before reading storage", async () => {
		const get = vi.fn();
		const response = await request(
			retainedIcon,
			{ ...env, TENANT_BUNDLES: { get } as unknown as R2Bucket },
			{ method: "POST" },
		);
		expect(response?.status).toBe(405);
		expect(response?.headers.get("Allow")).toBe("GET, HEAD");
		expect(get).not.toHaveBeenCalled();
	});
	it("redirects the blog index alias without redirecting its canonical", async () => {
		expectRedirect(
			await request("/blog?ref=source", env, { method: "HEAD" }),
			301,
			"https://tedix.dev/blog/?ref=source",
		);
		expect(await request("/blog/")).toBeNull();
	});
	it.each([
		["tedix.dev", "GET"],
		["www.tedix.dev", "GET"],
		["landing.tedix.dev", "HEAD"],
	])(
		"redirects article slash variants on %s for %s directly to the canonical host",
		async (host, method) => {
			const marketingEnv = {
				...env,
				MARKETING_DOMAINS: "tedix.dev,www.tedix.dev,landing.tedix.dev",
			};
			const article = `https://${host}/blog/example-post`;
			expectRedirect(
				await request(`${article}/?ref=source`, marketingEnv, { method }),
				301,
				"https://tedix.dev/blog/example-post?ref=source",
			);
			expect(await request(article, marketingEnv)).toBeNull();
		},
	);
});

describe("site routing publication validation", () => {
	it("accepts the published routing fixture", () => {
		expect(
			SiteRoutingDefinitionSchema.safeParse({ siteRouting: routing }).success,
		).toBe(true);
	});
	const [blog] = routing.legacyBlogs;
	const [media] = routing.retainedMedia;
	it.each([
		[
			"an HTTP origin",
			{ legacyBlogs: [{ ...blog, targetOrigin: "http://new.example" }] },
		],
		[
			"origin credentials",
			{
				legacyBlogs: [
					{ ...blog, targetOrigin: "https://user:password@new.example" },
				],
			},
		],
		[
			"an origin with a path",
			{ legacyBlogs: [{ ...blog, targetOrigin: "https://new.example/path" }] },
		],
		["duplicate source hosts", { legacyBlogs: [blog, blog] }],
		[
			"a key outside the retired media prefix",
			{ retainedMedia: [{ ...media, key: "tenant-bundles/site/main.js" }] },
		],
		[
			"a traversing key",
			{ retainedMedia: [{ ...media, key: "retired-media/../main.js" }] },
		],
		[
			"a cross-host media path",
			{ retainedMedia: [{ ...media, path: "//other.example/icon.ico" }] },
		],
	] as const)("rejects %s", (_case, overrides) => {
		expect(
			SiteRoutingDefinitionSchema.safeParse({
				siteRouting: { ...routing, ...overrides },
			}).success,
		).toBe(false);
	});
});
