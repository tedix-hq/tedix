import { env as workerEnv } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { SiteRoutingDefinitionSchema } from "@tedix/api-contract/schemas/site-routing";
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
import {
	isMarketingContactPath,
	marketingResponse,
	type MarketingEnv,
} from "./marketing";
import { dropRetiredHotThemeLink, patchReverseProxyHtml } from "./public-proxy";
import { tenantMediaKeyFromHref } from "./tenant-media";
const env = {
	MARKETING_DOMAINS: "landing.tedix.dev",
	CLI_DOWNLOAD_HOST: "downloads.tedix.dev",
} as MarketingEnv;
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
	it("drops only the retired hot-theme stylesheet links", () => {
		const kept =
			'<link rel="stylesheet" href="/_astro/PostCard.css">\n\t\t<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Exo+2">';
		const html = `<head>\n\t\t<link rel="stylesheet" href="/_tedix/theme.css" data-tedix-hot-theme>\n\t\t${kept}\n\t\t<link data-tedix-hot-theme rel="stylesheet" href="/_tedix/theme.css" />\n</head>`;
		expect(dropRetiredHotThemeLink(html)).toBe(`<head>\n\t\t${kept}\n</head>`);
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
		const download = await marketingResponse(
			new Request("https://tedix.dev/download/"),
			pageEnv,
		);
		const html = (await download?.text()) ?? "";
		expect(html).toContain("Tedix-0.2.10-darwin-arm64.dmg");
		expect(html).toContain("Tedix-0.2.10-darwin-x64.dmg");
		expect(html).toContain("0.3.3");
		expect(html).not.toContain("Tedix-0.2.10-darwin-arm64.zip");
		expect(html).toContain("/download/?channel=nightly");
		expect(html).not.toContain("Tedix-Nightly-0.2.11");
		const nightly = await marketingResponse(
			new Request("https://tedix.dev/download/?channel=nightly"),
			pageEnv,
		);
		const nightlyHtml = (await nightly?.text()) ?? "";
		expect(nightlyHtml).toContain(
			"/desktop/nightly/releases/0.2.11-nightly.20261130.1/Tedix-Nightly-0.2.11-nightly.20261130.1-darwin-arm64.dmg",
		);
		expect(nightlyHtml).not.toContain("Tedix-0.2.10-darwin-arm64.dmg");
		const history = await marketingResponse(
			new Request("https://tedix.dev/releases/"),
			pageEnv,
		);
		const historyHtml = (await history?.text()) ?? "";
		expect(historyHtml).toContain("Tedix-0.2.2-darwin-arm64.zip");
		expect(historyHtml).not.toContain("0.2.11");
		expect(historyHtml.indexOf("Desktop 0.2.10")).toBeLessThan(
			historyHtml.indexOf("Desktop 0.2.2"),
		);
	});
	it("uses one contact path match for the route and nested restore permit", () => {
		expect(isMarketingContactPath("/api/contact")).toBe(true);
		expect(isMarketingContactPath("/api/contact///")).toBe(true);
		expect(isMarketingContactPath("/api/contact/other")).toBe(false);
	});
	it("serves an RFC 9116 security.txt on marketing hosts", async () => {
		const r = await marketingResponse(
			new Request("https://landing.tedix.dev/.well-known/security.txt"),
			env,
		);
		expect(r?.status).toBe(200);
		expect(r?.headers.get("Content-Type")).toMatch(/^text\/plain/);
		expect(await r?.text()).toContain("Contact: mailto:security@tedix.dev");
	});
	it("redirects /health and answers /health/ with the deployed sha", async () => {
		const r = await marketingResponse(
			new Request("https://landing.tedix.dev/health"),
			{ ...env, GIT_SHA: "abc123" },
		);
		expect(r?.status).toBe(308);
		expect(r?.headers.get("Location")).toBe(
			"https://landing.tedix.dev/health/",
		);
		const tenantEnv = {
			...env,
			MARKETING_SITE_SLUG: "example-marketing",
			GIT_SHA: "abc123",
		};
		const tenantHealth = await marketingResponse(
			new Request("https://example-marketing.cms.tedix.dev/health/"),
			tenantEnv,
		);
		expect(tenantHealth?.status).toBe(200);
		expect(await tenantHealth?.json()).toEqual({
			status: "ok",
			deployedSha: "abc123",
			runtimePermitOwnerId: expect.stringMatching(/^[0-9a-f]{40}$/),
		});
		const staged = await marketingResponse(
			new Request("https://example-marketing.cms.tedix.dev/health?probe=1", {
				method: "HEAD",
				headers: { "X-Tedix-Public-Host": "landing.tedix.dev" },
			}),
			tenantEnv,
		);
		expect(staged?.status).toBe(308);
		expect(staged?.headers.get("Location")).toBe(
			"https://landing.tedix.dev/health/?probe=1",
		);
		expect(
			await marketingResponse(
				new Request("https://customer.cms.tedix.dev/health"),
				tenantEnv,
			),
		).toBeNull();
	});
	it("leaves root icons and share images to the tenant theme", async () => {
		for (const path of ["/favicon.ico", "/og-image.png", "/og-image.jpg"]) {
			expect(
				await marketingResponse(
					new Request(`https://landing.tedix.dev${path}`),
					env,
				),
			).toBeNull();
		}
	});

	it("does not expose services on other CMS tenant hosts", async () => {
		expect(
			await marketingResponse(
				new Request("https://customer.cms.tedix.dev/api/catalog/apps"),
				env,
			),
		).toBeNull();
		expect(mocks.list).not.toHaveBeenCalled();
	});
	it("serves only marketing API adapters on the marketing tenant origin", async () => {
		const tenantEnv = {
			...env,
			MARKETING_SITE_SLUG: "tedix-landing",
		};
		mocks.list.mockResolvedValue({ apps: [], total: 0 });
		const catalog = await marketingResponse(
			new Request(
				"https://tedix-landing.cms.tedix.dev/api/catalog/apps/?search=slack",
			),
			tenantEnv,
		);
		expect(catalog?.status).toBe(200);
		expect(mocks.list).toHaveBeenCalledWith(
			expect.objectContaining({ search: "slack" }),
		);
		const contact = await marketingResponse(
			new Request("https://tedix-landing.cms.tedix.dev/api/contact", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: "{}",
			}),
			tenantEnv,
		);
		expect(contact?.status).toBe(400);
		expect(
			await marketingResponse(
				new Request("https://tedix-landing.cms.tedix.dev/waitlist"),
				tenantEnv,
			),
		).toBeNull();
		expect(
			await marketingResponse(
				new Request("https://customer.cms.tedix.dev/api/contact", {
					method: "POST",
				}),
				tenantEnv,
			),
		).toBeNull();
	});
	it("bounds reads and does not forward arbitrary RPC methods", async () => {
		mocks.list.mockResolvedValue({ apps: [], total: 0 });
		const r = await marketingResponse(
			new Request(
				"https://landing.tedix.dev/api/catalog/apps?limit=10000&offset=-2&healthStatus=healthy&sortBy=evil",
			),
			env,
		);
		expect(r?.status).toBe(200);
		expect(mocks.list).toHaveBeenCalledWith(
			expect.objectContaining({
				limit: 200,
				offset: 0,
				healthStatus: "healthy",
				sortBy: undefined,
			}),
		);
		expect(
			(
				await marketingResponse(
					new Request("https://landing.tedix.dev/api/catalog/delete"),
					env,
				)
			)?.status,
		).toBe(404);
	});
	it("restores the search browser TTL on edge hits without another catalog read", async () => {
		const stored = new Map<string, Response>();
		const put = vi.fn(async (key: string, response: Response) => {
			stored.set(key, response);
		});
		vi.stubGlobal("caches", {
			default: {
				put,
				match: async (key: string) => {
					const response = stored.get(key)?.clone();
					if (response) {
						response.headers.set("Cache-Control", "public, max-age=14400");
						response.headers.set("CF-Cache-Status", "HIT");
						response.headers.set("Age", "4");
					}
					return response;
				},
			},
		});
		try {
			mocks.list.mockResolvedValue({ apps: [], total: 0 });
			const url = "https://landing.tedix.dev/api/catalog/apps/?search=slack";
			const first = await marketingResponse(new Request(url), env);
			const repeated = await marketingResponse(new Request(url), env);
			expect(first?.headers.get("Cache-Control")).toBe("public, max-age=60");
			expect(repeated?.headers.get("Cache-Control")).toBe("public, max-age=60");
			expect(repeated?.headers.get("CF-Cache-Status")).toBe("HIT");
			expect(repeated?.headers.get("Age")).toBe("4");
			expect(await repeated?.json()).toEqual({ apps: [], total: 0 });
			expect(stored.get(url)?.headers.get("Cache-Control")).toBe(
				"public, max-age=60",
			);
			expect(put).toHaveBeenCalledTimes(1);
			expect(mocks.list).toHaveBeenCalledTimes(1);
			const security = await marketingResponse(
				new Request("https://landing.tedix.dev/.well-known/security.txt"),
				env,
			);
			expect(security?.headers.get("Cache-Control")).toBe(
				"public, max-age=86400",
			);
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it("shares one catalog read between identical concurrent searches", async () => {
		mocks.list.mockClear();
		let release: (value: unknown) => void = () => undefined;
		mocks.list.mockReturnValue(
			new Promise((resolve) => {
				release = resolve;
			}),
		);
		const url =
			"https://landing.tedix.dev/api/catalog/apps/?search=butter&healthStatus=healthy";
		const first = marketingResponse(new Request(url), env);
		const second = marketingResponse(new Request(url), env);
		await new Promise((resolve) => setTimeout(resolve, 0));
		release({ apps: [], total: 0 });
		const responses = await Promise.all([first, second]);
		expect(responses.map((r) => r?.status)).toEqual([200, 200]);
		expect(await responses[1]!.json()).toEqual({ apps: [], total: 0 });
		expect(mocks.list).toHaveBeenCalledTimes(1);
	});
	it("serves concurrent and consecutive catalog reads across independent workerd request contexts", async () => {
		const namespace = (
			workerEnv as unknown as { DB_DO: DurableObjectNamespace<EmDashDB> }
		).DB_DO;
		const stubA = namespace.get(namespace.newUniqueId());
		const stubB = namespace.get(namespace.newUniqueId());
		const stubC = namespace.get(namespace.newUniqueId());
		let release: (value: unknown) => void = () => undefined;
		mocks.getBySlug.mockReturnValue(
			new Promise((resolve) => {
				release = resolve;
			}),
		);
		const url = "https://landing.tedix.dev/api/catalog/app?slug=speakcad";
		const first = runInDurableObject(stubA, async () => {
			const res = await marketingResponse(new Request(url), env);
			return {
				status: res?.status,
				cacheControl: res?.headers.get("Cache-Control"),
				body: await res?.json(),
			};
		});
		const second = runInDurableObject(stubB, async () => {
			const res = await marketingResponse(new Request(url), env);
			return {
				status: res?.status,
				cacheControl: res?.headers.get("Cache-Control"),
				body: await res?.json(),
			};
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		release({ slug: "speakcad", name: "SpeakCAD" });
		const [a, b] = await Promise.all([first, second]);
		expect(a).toEqual({
			status: 200,
			cacheControl: "public, max-age=60",
			body: { slug: "speakcad", name: "SpeakCAD" },
		});
		expect(b).toEqual(a);
		expect(mocks.getBySlug).toHaveBeenCalledTimes(1);

		const third = await runInDurableObject(stubC, async () => {
			const res = await marketingResponse(new Request(url), env);
			return {
				status: res?.status,
				cacheControl: res?.headers.get("Cache-Control"),
				body: await res?.json(),
			};
		});
		expect(third).toEqual(a);
		expect(mocks.getBySlug).toHaveBeenCalledTimes(1);
	});
	it("ignores a search term shorter than three letters", async () => {
		mocks.list.mockClear();
		mocks.list.mockResolvedValue({ apps: [], total: 0 });
		await marketingResponse(
			new Request("https://landing.tedix.dev/api/catalog/apps/?search=bu"),
			env,
		);
		expect(mocks.list).toHaveBeenCalledWith(
			expect.objectContaining({ search: undefined }),
		);
	});
	it("refuses a visitor's searches past the rate limit without reading D1", async () => {
		mocks.list.mockClear();
		const limit = vi.fn(async () => ({ success: false }));
		const response = await marketingResponse(
			new Request("https://landing.tedix.dev/api/catalog/apps/?search=butter", {
				headers: { "cf-connecting-ip": "203.0.113.7" },
			}),
			{
				...env,
				CATALOG_SEARCH_RATE_LIMITER: { limit } as unknown as RateLimit,
			},
		);
		expect(response?.status).toBe(429);
		expect(limit).toHaveBeenCalledWith({ key: "203.0.113.7" });
		expect(mocks.list).not.toHaveBeenCalled();
	});
	it("keeps missing app URLs as honest 404s", async () => {
		mocks.getBySlug.mockRejectedValue({ code: "NOT_FOUND" });
		expect(
			(
				await marketingResponse(
					new Request("https://landing.tedix.dev/api/catalog/app?slug=missing"),
					env,
				)
			)?.status,
		).toBe(404);
	});
	it("returns retryable failure when catalog is unavailable", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			mocks.list.mockRejectedValue(
				new Error("buyer@example.com", {
					cause: new TypeError("private request body"),
				}),
			);
			expect(
				(
					await marketingResponse(
						new Request("https://landing.tedix.dev/api/catalog/apps"),
						env,
					)
				)?.status,
			).toBe(503);
			expect(log).toHaveBeenCalledWith({
				component: "cms-runtime",
				event: "cms.marketing_catalog_unavailable",
				exception: { type: "Error", cause: { type: "TypeError" } },
			});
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
		const response = await marketingResponse(
			new Request(
				"https://landing.tedix.dev/api/catalog/tools.json?slug=example",
			),
			env,
		);
		expect(response?.status).toBe(200);
		expect(await response?.json()).toEqual(tools);
		expect(mocks.getBySlug).toHaveBeenCalledWith({ slug: "example" });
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
			const response = await marketingResponse(
				new Request("https://landing.tedix.dev/api/contact", {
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
				}),
				requestEnv,
			);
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
		const r = await marketingResponse(
			new Request("https://landing.tedix.dev" + path),
			env,
		);
		expect(r?.status).toBe(status);
		expect(r?.headers.get("Location")).toBe(target);
	});
	it("leaves the canonical EuroLabs page to native Emdash routing", async () => {
		for (const path of ["/EuroLabs", "/EuroLabs/"]) {
			expect(
				await marketingResponse(
					new Request("https://landing.tedix.dev" + path),
					env,
				),
			).toBeNull();
		}
	});
	it("rejects invalid contact requests before platform write", async () => {
		const r = await marketingResponse(
			new Request("https://landing.tedix.dev/api/contact", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: "{}",
			}),
			env,
		);
		expect(r?.status).toBe(400);
		expect(mocks.create).not.toHaveBeenCalled();
	});
	it.each([
		["/posts/article/", "/journal/article"],
		["/posts/retired?source=old", "/journal/article"],
		["/posts/unknown/", "/journal"],
		["/posts/toString", "/journal"],
		["/posts/__proto__", "/journal"],
		["/category/sample/", "/journal"],
		["/", "/journal"],
		["/rss.xml?source=old", "/rss.xml"],
	])(
		"redirects configured blog path %s without forwarding the old query",
		async (path, target) => {
			const response = await marketingResponse(
				new Request(`https://old.example${path}`),
				env,
			);
			expect(response?.status).toBe(301);
			expect(response?.headers.get("Location")).toBe(
				`https://new.example${target}`,
			);
		},
	);
	it.each(["GET", "HEAD"])(
		"redirects only inventoried media for %s",
		async (method) => {
			const response = await marketingResponse(
				new Request(
					"https://old.example/_emdash/api/media/file/old.png?download=1",
					{ method },
				),
				env,
			);
			expect(response?.status).toBe(301);
			expect(response?.headers.get("Location")).toBe(
				"https://new.example/_emdash/api/media/file/new.png",
			);
		},
	);
	it("preserves legacy blog redirect methods and leaves excluded media methods untouched", async () => {
		expect(
			(
				await marketingResponse(
					new Request("https://old.example/posts/article", { method: "POST" }),
					env,
				)
			)?.status,
		).toBe(301);
		expect(
			await marketingResponse(
				new Request("https://old.example/_emdash/api/media/file/old.png", {
					method: "POST",
				}),
				env,
			),
		).toBeNull();
	});
	it.each(["/_emdash/admin/", "/_emdash/api/media/file/unlisted.png"])(
		"leaves excluded path %s to tenant routing",
		async (path) => {
			expect(
				await marketingResponse(new Request(`https://old.example${path}`), env),
			).toBeNull();
		},
	);
	it("does not invent routing when the installation policy is absent", async () => {
		mocks.routing.mockResolvedValue(null);
		expect(
			await marketingResponse(
				new Request("https://old.example/posts/article"),
				env,
			),
		).toBeNull();
		expect(
			await marketingResponse(
				new Request("https://new.example/retained/icon.ico"),
				env,
			),
		).toBeNull();
	});
	it("fails closed when retained bytes are missing or altered", async () => {
		const get = vi
			.fn()
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({
				arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
			});
		const request = new Request("https://new.example/retained/icon.ico");
		const retainedEnv = {
			...env,
			TENANT_BUNDLES: { get } as unknown as R2Bucket,
		};
		expect((await marketingResponse(request, retainedEnv))?.status).toBe(503);
		expect((await marketingResponse(request, retainedEnv))?.status).toBe(503);
		expect(get).toHaveBeenCalledWith("retired-media/sample/icon.ico");
	});
	it.each(["GET", "HEAD"])(
		"serves verified retained bytes for %s",
		async (method) => {
			const get = vi.fn().mockResolvedValue({
				arrayBuffer: async () => new TextEncoder().encode("abc").buffer,
			});
			const response = await marketingResponse(
				new Request("https://new.example/retained/icon.ico", { method }),
				{ ...env, TENANT_BUNDLES: { get } as unknown as R2Bucket },
			);
			expect(response?.status).toBe(200);
			expect(response?.headers.get("Content-Length")).toBe("3");
			expect(response?.headers.get("X-Content-Type-Options")).toBe("nosniff");
			expect(await response?.text()).toBe(method === "HEAD" ? "" : "abc");
		},
	);
	it("rejects unsupported retained-media methods before reading storage", async () => {
		const get = vi.fn();
		const response = await marketingResponse(
			new Request("https://new.example/retained/icon.ico", { method: "POST" }),
			{ ...env, TENANT_BUNDLES: { get } as unknown as R2Bucket },
		);
		expect(response?.status).toBe(405);
		expect(response?.headers.get("Allow")).toBe("GET, HEAD");
		expect(get).not.toHaveBeenCalled();
	});
	it.each(["GET", "HEAD"])(
		"redirects the blog index alias for %s without redirecting its canonical",
		async (method) => {
			const response = await marketingResponse(
				new Request("https://landing.tedix.dev/blog?ref=source", { method }),
				env,
			);
			expect(response?.status).toBe(301);
			expect(response?.headers.get("Location")).toBe(
				"https://tedix.dev/blog/?ref=source",
			);
			expect(
				await marketingResponse(
					new Request("https://landing.tedix.dev/blog/", { method }),
					env,
				),
			).toBeNull();
		},
	);
	it.each(["tedix.dev", "www.tedix.dev", "landing.tedix.dev"])(
		"redirects article slash variants on %s directly to the canonical host",
		async (host) => {
			const marketingEnv = {
				...env,
				MARKETING_DOMAINS: "tedix.dev,www.tedix.dev,landing.tedix.dev",
			};
			for (const method of ["GET", "HEAD"]) {
				const redirect = await marketingResponse(
					new Request(`https://${host}/blog/example-post/?ref=source`, {
						method,
					}),
					marketingEnv,
				);
				expect(redirect?.status).toBe(301);
				expect(redirect?.headers.get("Location")).toBe(
					"https://tedix.dev/blog/example-post?ref=source",
				);
			}
			expect(
				await marketingResponse(
					new Request(`https://${host}/blog/example-post`),
					marketingEnv,
				),
			).toBeNull();
		},
	);
});

describe("site routing publication validation", () => {
	it("rejects unsafe destinations and retained storage paths", () => {
		expect(
			SiteRoutingDefinitionSchema.safeParse({ siteRouting: routing }).success,
		).toBe(true);
		for (const targetOrigin of [
			"http://new.example",
			"https://user:password@new.example",
			"https://new.example/path",
			"https://new.example?query=1",
		]) {
			expect(
				SiteRoutingDefinitionSchema.safeParse({
					siteRouting: {
						...routing,
						legacyBlogs: [{ ...routing.legacyBlogs[0], targetOrigin }],
					},
				}).success,
			).toBe(false);
		}
		for (const key of [
			"tenant-bundles/site/main.js",
			"retired-media/../main.js",
			"retired-media/sample/../../main.js",
		]) {
			expect(
				SiteRoutingDefinitionSchema.safeParse({
					siteRouting: {
						...routing,
						retainedMedia: [{ ...routing.retainedMedia[0], key }],
					},
				}).success,
			).toBe(false);
		}
		expect(
			SiteRoutingDefinitionSchema.safeParse({
				siteRouting: {
					...routing,
					retainedMedia: [
						{ ...routing.retainedMedia[0], path: "//other.example/icon.ico" },
					],
				},
			}).success,
		).toBe(false);
		expect(
			SiteRoutingDefinitionSchema.safeParse({
				siteRouting: {
					...routing,
					legacyBlogs: [routing.legacyBlogs[0], routing.legacyBlogs[0]],
				},
			}).success,
		).toBe(false);
	});
});
