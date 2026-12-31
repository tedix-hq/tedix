import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import { createRoutesFromEntries } from "../templates/marketing/node_modules/astro/dist/core/routing/create-manifest.js";
import { Router } from "../templates/marketing/node_modules/astro/dist/core/routing/router.js";

function starterRoutes(starter = "tedix") {
	const pages = fileURLToPath(
		new URL(`../templates/${starter}/src/pages/`, import.meta.url),
	);
	const entries: Array<{ path: string; isDir: boolean }> = [];
	function walk(directory: string, prefix = "") {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const path = prefix ? `${prefix}/${entry.name}` : entry.name;
			entries.push({ path, isDir: entry.isDirectory() });
			if (entry.isDirectory()) walk(join(directory, entry.name), path);
		}
	}
	walk(pages);
	const settings = {
		config: { output: "server", base: "/", trailingSlash: "ignore" },
		pageExtensions: [],
	} as unknown as Parameters<typeof createRoutesFromEntries>[1];
	const logger = { warn: () => undefined } as unknown as Parameters<
		typeof createRoutesFromEntries
	>[2];
	const routes = createRoutesFromEntries(entries, settings, logger);
	const router = new Router(routes, {
		base: "/",
		trailingSlash: "ignore",
		buildFormat: "directory",
	});
	return {
		routes,
		match(path: string) {
			const result = router.match(path);
			return result.type === "match" ? result.route.route : null;
		},
		params(path: string) {
			const result = router.match(path);
			return result.type === "match" ? result.params : null;
		},
	};
}

describe("tedix starter locale routes", () => {
	it("routes localized content to explicit pages before the generic catchall", () => {
		const { match } = starterRoutes();
		expect(match("/fr/")).toBe("/[locale]");
		expect(match("/fr/about/")).toBe("/[...path]");
		expect(match("/fr/pages/about/")).toBe("/[locale]/pages/[slug]");
		expect(match("/fr/posts/")).toBe("/[locale]/posts");
		expect(match("/fr/posts/preuve-archive-native/")).toBe(
			"/[locale]/posts/[slug]",
		);
		// Astro gives the .md catchall precedence over a dynamic locale route.
		// Its handler dispatches conventional localized posts before native patterns.
		expect(match("/fr/posts/preuve-archive-native.md")).toBe("/[...path].md");
		expect(match("/fr/category/archive-proof/")).toBe(
			"/[locale]/category/[slug]",
		);
		expect(match("/fr/tag/archive-proof/")).toBe("/[locale]/tag/[slug]");
	});

	it("keeps default-locale routes at the root without a competing SSR pattern", () => {
		const { routes, match } = starterRoutes();
		expect(match("/posts/native-taxonomy-archive-proof/")).toBe(
			"/posts/[slug]",
		);
		expect(match("/category/archive-proof/")).toBe("/category/[slug]");
		expect(match("/pages/about/")).toBe("/[...path]");
		const patterns = routes
			.filter((route) => route.type === "page")
			.map((route) => route.pattern.source);
		expect(new Set(patterns).size).toBe(patterns.length);
	});
});

// A published translation answered "Page not found" when this route went missing.
it("gives translated pages of the marketing starter an address", () => {
	const { match } = starterRoutes("marketing");
	expect(match("/de/contact")).toBe("/[locale]/[slug]");
	expect(match("/de")).toBe("/[slug]");
});

it.each([
	["starter", "/about", "/posts/example", "/posts"],
	["blog", "/pages/about", "/posts/example", "/posts"],
	["portfolio", "/about", "/work/example", "/work"],
	["blank", "/pages/about", "/posts/example", "/"],
])(
	"keeps original and translated content routes distinct in %s",
	(starter, page, detail, index) => {
		const { match, params } = starterRoutes(starter);
		for (const path of [page, detail]) {
			const translated = `/de${path}`;
			expect(match(translated)).toBe(match(path));
			expect(params(path)).toMatchObject({
				locale: undefined,
				slug: path.split("/").pop(),
			});
			expect(params(translated)).toEqual({ ...params(path), locale: "de" });
		}
		expect(match(index)).toBe(index);
	},
);
