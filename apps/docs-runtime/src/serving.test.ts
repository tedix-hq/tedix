import { candidateObjectPaths } from "@tedix/worker-kit/docs-object-paths";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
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
