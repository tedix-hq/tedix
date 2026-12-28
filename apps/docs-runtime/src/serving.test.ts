import { candidateObjectPaths } from "@tedix/worker-kit/docs-object-paths";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	parseHostAliases,
	resolveSiteSlug,
	type RuntimeDocsSite,
	serveDocsSite,
} from "./serving";

const bucket = (env as { DOCS_BUILDS: R2Bucket }).DOCS_BUILDS;
const site: RuntimeDocsSite = {
	id: "site-1",
	orgSlug: "acme",
	slug: "help",
	status: "active",
	accessMode: "public",
	activeBuildId: "build-1",
	descopeTenantId: null,
};

describe("resolveSiteSlug", () => {
	it("maps the apex docs hostname to the configured root site", () => {
		expect(resolveSiteSlug("docs.tedix.dev", "docs.tedix.dev", "tedix")).toBe(
			"tedix",
		);
	});

	it("maps tenant subdomains and rejects nested or unrelated hosts", () => {
		expect(
			resolveSiteSlug("acme.docs.tedix.dev", "docs.tedix.dev", "tedix"),
		).toBe("acme");
		expect(
			resolveSiteSlug("x.acme.docs.tedix.dev", "docs.tedix.dev", "tedix"),
		).toBeNull();
		expect(
			resolveSiteSlug("docs.example.com", "docs.tedix.dev", "tedix"),
		).toBeNull();
	});

	it("maps configured exact host aliases without changing site slugs", () => {
		const aliases = parseHostAliases(
			JSON.stringify({ "help.acme.example": "acme-help" }),
		);
		expect(
			resolveSiteSlug("HELP.ACME.EXAMPLE", "docs.tedix.dev", "tedix", aliases),
		).toBe("acme-help");
	});

	it("rejects malformed host alias configuration", () => {
		expect(() => parseHostAliases("[]")).toThrow();
		expect(() =>
			parseHostAliases(JSON.stringify({ "docs.example.com": "bad/slug" })),
		).toThrow();
	});
});

describe("static object resolution", () => {
	it("rejects traversal before resolving storage paths", () => {
		expect(candidateObjectPaths("/../private")).toEqual([]);
		expect(candidateObjectPaths("/%2e%2e/private")).toEqual([]);
	});

	it("redirects the selected alias to the human root with its query", async () => {
		await bucket.put(
			"sites/site-1/builds/build-1/manifest.json",
			JSON.stringify({ entryPath: "/readme" }),
		);
		const response = await serveDocsSite(
			new Request("https://help.example/readme/?from=search"),
			bucket,
			site,
		);

		expect(response.status).toBe(308);
		expect(response.headers.get("Location")).toBe(
			"https://help.example/?from=search",
		);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
	});

	it.each([
		{ build: "legacy-build", manifest: { files: ["index/index.html"] } },
		{ build: "readme-entry-build", manifest: { entryPath: "/readme" } },
	])(
		"serves /index as HTML when it is not the entry alias ($build)",
		async ({ build, manifest }) => {
			const html = "<h1>Index page</h1>";
			await bucket.put(
				`sites/site-1/builds/${build}/manifest.json`,
				JSON.stringify(manifest),
			);
			await bucket.put(`sites/site-1/builds/${build}/index/index.html`, html);
			const response = await serveDocsSite(
				new Request("https://help.example/index"),
				bucket,
				{ ...site, activeBuildId: build },
			);

			expect(response.status).toBe(200);
			expect(response.headers.get("Content-Type")).toContain("text/html");
			expect(await response.text()).toBe(html);
		},
	);

	it.each([
		{ requestPath: "/readme.md", storedPath: "readme/index.md" },
		{ requestPath: "/index/index.md", storedPath: "index.md" },
	])(
		"serves $requestPath as Markdown from $storedPath",
		async ({ requestPath, storedPath }) => {
			const markdown = "# Entry page";
			await bucket.put(`sites/site-1/builds/build-1/${storedPath}`, markdown);
			const response = await serveDocsSite(
				new Request(`https://help.example${requestPath}`),
				bucket,
				site,
			);

			expect(response.status).toBe(200);
			expect(response.headers.get("Content-Type")).toContain("text/markdown");
			expect(await response.text()).toBe(markdown);
		},
	);
});

describe("site cache boundaries", () => {
	it("allows immutable caching only for the public asset", async () => {
		await bucket.put("sites/site-1/builds/build-1/_astro/app.js", "export {};");
		const request = new Request("https://help.example/_astro/app.js", {
			method: "HEAD",
		});
		const publicAsset = await serveDocsSite(request, bucket, site);
		const protectedAsset = await serveDocsSite(request, bucket, {
			...site,
			accessMode: "organization",
		});

		expect(publicAsset.headers.get("Cache-Control")).toMatch(
			/^public, .*\bimmutable\b/,
		);
		expect(publicAsset.headers.get("X-Robots-Tag")).toBeNull();
		expect(protectedAsset.headers.get("Cache-Control")).toBe(
			"private, no-store",
		);
		expect(protectedAsset.headers.get("Vary")).toBe("Cookie, Authorization");
		expect(protectedAsset.headers.get("X-Robots-Tag")).toContain("noindex");
	});
});

describe("HEAD requests", () => {
	const headSite = { ...site, activeBuildId: "head-build" };
	const prefix = "sites/site-1/builds/head-build/";

	async function compareWithGet(
		path: string,
		target: RuntimeDocsSite,
		headers?: HeadersInit,
	) {
		const url = `https://help.example${path}`;
		const get = await serveDocsSite(
			new Request(url, { headers }),
			bucket,
			target,
		);
		await get.body?.cancel();
		const getSpy = vi.spyOn(bucket, "get");
		const headSpy = vi.spyOn(bucket, "head");
		try {
			const head = await serveDocsSite(
				new Request(url, { method: "HEAD", headers }),
				bucket,
				target,
			);
			expect(getSpy).not.toHaveBeenCalled();
			expect(head.body).toBeNull();
			expect(head.status).toBe(get.status);
			expect([...head.headers]).toEqual([...get.headers]);
			return { head, keys: headSpy.mock.calls.map(([key]) => key) };
		} finally {
			getSpy.mockRestore();
			headSpy.mockRestore();
		}
	}

	it("matches GET without reading content from storage", async () => {
		await bucket.put(`${prefix}guide/index.html`, "<h1>Guide</h1>", {
			httpMetadata: { contentLanguage: "en" },
		});

		const hit = await compareWithGet("/guide", headSite);
		expect(hit.head.status).toBe(200);
		expect(hit.head.headers.get("Content-Language")).toBe("en");
		expect(hit.keys).toEqual([`${prefix}guide`, `${prefix}guide/index.html`]);

		const etag = hit.head.headers.get("ETag") ?? "";
		const fresh = await compareWithGet("/guide", headSite, {
			"If-None-Match": etag,
		});
		expect(fresh.head.status).toBe(304);
		const stale = await compareWithGet("/guide", headSite, {
			"If-None-Match": '"stale"',
		});
		expect(stale.head.status).toBe(200);

		const plainMiss = await compareWithGet("/missing", headSite);
		expect(plainMiss.head.status).toBe(404);
		expect(plainMiss.head.headers.get("ETag")).toBeNull();

		await bucket.put(`${prefix}404.html`, "<h1>Missing</h1>");
		for (const accessMode of ["public", "organization"] as const) {
			const miss = await compareWithGet("/missing", {
				...headSite,
				accessMode,
			});
			expect(miss.head.status).toBe(404);
			expect(miss.head.headers.get("ETag")).not.toBeNull();
			expect(miss.keys.at(-1)).toBe(`${prefix}404.html`);
		}
	});

	it("sends no body for sites that are paused or unpublished", async () => {
		const paused = await compareWithGet("/", { ...site, status: "paused" });
		expect(paused.head.status).toBe(503);
		const unpublished = await compareWithGet("/", {
			...site,
			activeBuildId: null,
		});
		expect(unpublished.head.status).toBe(404);
	});
});
