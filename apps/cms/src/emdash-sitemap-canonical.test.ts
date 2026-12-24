import { readFileSync } from "node:fs";
import { settingsUpdateBody } from "emdash/api/schemas";
import { describe, expect, it } from "vite-plus/test";

// Exercise the installed, patched endpoint while substituting its runtime services.
const source = readFileSync(
	new URL(
		"../templates/tedix/node_modules/emdash/dist/astro/routes/sitemap-_collection_.xml.mjs",
		import.meta.url,
	),
	"utf8",
);
const loadEndpoint = new Function(
	"handleSitemapData",
	"getSiteSettingsWithDb",
	"getPublicSiteUrl",
	"resolveLocalizedContentRoutePath",
	"getI18nConfig",
	"isI18nEnabled",
	"buildSeoImageUrl",
	"virtualConfig",
	"parseCollectionSitemapName",
	source
		.replace(/^import .*;$/gm, "")
		.replace(/^export .*;$/gm, "")
		.replaceAll("import.meta.env.BASE_URL", '"/"') + "\nreturn GET;",
);

it("uses same-site canonicals, falls back for absent or invalid overrides, and omits external pages", async () => {
	const entries = [
		{ slug: "home", canonical: "https://personal.example/" },
		{ slug: "articles", canonical: "https://personal.example/writing/" },
		{ slug: "about", canonical: null },
		{ slug: "contact", canonical: "https://[" },
		{ slug: "syndicated", canonical: "https://other.example/" },
	].map((entry) => ({
		...entry,
		id: entry.slug,
		locale: "en",
		translationGroup: entry.slug,
		updatedAt: "2026-10-04T09:00:00Z",
	}));
	const get = loadEndpoint(
		async () => ({
			success: true,
			data: {
				collections: [
					{
						collection: "pages",
						urlPattern: "/{slug}",
						entries,
						translations: [],
					},
				],
			},
		}),
		async () => ({ url: "https://personal.example" }),
		() => "https://personal.example",
		async ({ slug }: { slug: string }) => `/${slug}`,
		() => ({ defaultLocale: "en", locales: ["en"] }),
		() => true,
		() => "",
		{},
		(name: string) => ({ collection: name, page: 1 }),
	);
	const response = await get({
		params: { collection: "pages" },
		locals: { emdash: { db: {} } },
		url: new URL("https://personal.example/sitemap-pages.xml"),
	});
	expect(response.headers.get("X-EmDash-Sitemap-Canonical")).toBe("1");
	const xml = await response.text();
	expect(xml.match(/<loc>[^<]+<\/loc>/g)).toEqual([
		"<loc>https://personal.example/</loc>",
		"<loc>https://personal.example/writing/</loc>",
		"<loc>https://personal.example/about</loc>",
		"<loc>https://personal.example/contact</loc>",
	]);
	expect(xml).toContain('href="https://personal.example/"');
});

const hreflangSource = readFileSync(
	new URL("../node_modules/emdash/dist/seo/hreflang.mjs", import.meta.url),
	"utf8",
);
const loadHreflang = new Function(
	"ContentRepository",
	"getCollectionInfoWithDb",
	"resolveLocalizedContentRoutePath",
	"isI18nEnabled",
	"getI18nConfig",
	"withBasePath",
	hreflangSource
		.replace(/^import .*;$/gm, "")
		.replace(/^export .*;$/gm, "")
		.replaceAll("import.meta.env.BASE_URL", '"/"') +
		"\nreturn getHreflangAlternatesWithDb;",
);

async function alternates(seo: Array<Record<string, unknown>>) {
	const variants = ["en", "de"].map((locale) => ({
		id: locale,
		slug: "home",
		locale,
		status: "published",
		translationGroup: "home",
	}));
	const query = {
		select: () => query,
		where: () => query,
		execute: async () => seo,
	};
	const get = loadHreflang(
		class {
			findByIdOrSlug = async () => variants[0];
			findTranslations = async () => variants;
		},
		async () => ({ urlPattern: "/{slug}" }),
		async ({ locale }: { locale: string }) =>
			locale === "en" ? "/home" : "/de/home",
		() => true,
		() => ({ defaultLocale: "en" }),
		(url: string) => url,
	);
	return get({ selectFrom: () => query }, "pages", "en", {
		siteUrl: "https://personal.example",
	});
}

describe("Native hreflang canonical overrides", () => {
	it("uses each published variant's SEO canonical, matching the sitemap", async () => {
		expect(
			await alternates([
				{ content_id: "en", seo_canonical: "https://personal.example/" },
				{ content_id: "de", seo_canonical: "/de/" },
			]),
		).toEqual([
			{ hreflang: "de", href: "https://personal.example/de/" },
			{ hreflang: "en", href: "https://personal.example/" },
			{ hreflang: "x-default", href: "https://personal.example/" },
		]);
	});

	it("excludes noindex and externally canonicalized variants", async () => {
		expect(await alternates([{ content_id: "en", seo_no_index: 1 }])).toEqual(
			[],
		);
		expect(
			await alternates([
				{ content_id: "de", seo_canonical: "https://other.example/" },
			]),
		).toEqual([
			{ hreflang: "en", href: "https://personal.example/home" },
			{ hreflang: "x-default", href: "https://personal.example/home" },
		]);
	});
});

const indexSource = readFileSync(
	new URL(
		"../node_modules/emdash/dist/astro/routes/sitemap.xml.mjs",
		import.meta.url,
	),
	"utf8",
);
const loadIndex = new Function(
	"handleSitemapIndexData",
	"getSiteSettingsWithDb",
	"getPublicSiteUrl",
	indexSource
		.replace(/^import .*;$/gm, "")
		.replace(/^export .*;$/gm, "")
		.replaceAll("import.meta.env.BASE_URL", '"/"') + "\nreturn GET;",
);

it("keeps native collection sitemaps and lists configured children once without unsafe URLs", async () => {
	const get = loadIndex(
		async () => ({
			success: true,
			data: {
				sitemaps: [{ collection: "pages", page: 1, lastmod: "2026-11-21" }],
			},
		}),
		async () => ({
			seo: {
				additionalSitemaps: [
					"/sitemap-apps.xml",
					"/sitemap-apps.xml",
					"/sitemap-pages.xml",
					"https://other.example/sitemap.xml",
					"/sitemap.xml",
				],
			},
		}),
		() => "https://personal.example",
	);
	const response = await get({
		locals: { emdash: { db: {} } },
		url: new URL("https://personal.example/sitemap.xml"),
	});
	expect(response.status).toBe(200);
	const xml = await response.text();
	expect(xml.match(/<loc>[^<]+<\/loc>/g)).toEqual([
		"<loc>https://personal.example/sitemap-pages.xml</loc>",
		"<loc>https://personal.example/sitemap-apps.xml</loc>",
	]);
});

it("retains local child sitemaps and rejects external URLs in native settings writes", () => {
	const input = { seo: { additionalSitemaps: ["/sitemap-catalog.xml"] } };
	expect(settingsUpdateBody.parse(input)).toMatchObject(input);
	expect(
		settingsUpdateBody.safeParse({
			seo: { additionalSitemaps: ["https://other.example/sitemap.xml"] },
		}).success,
	).toBe(false);
});
