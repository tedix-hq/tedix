import type { APIRoute } from "astro";
import { getHomeAlternateLinks, localizeHomePath, supportedLocaleCodes } from "../i18n/content";

const TEDIX_BASE_DOMAINS = ["tedix.dev", "tedi.club", "tedi.studio"];

function isTedixBaseDomain(hostname: string): boolean {
	return TEDIX_BASE_DOMAINS.some(
		(domain) => hostname === domain || hostname === `www.${domain}`,
	);
}

export const GET: APIRoute = ({ request }) => {
	const url = new URL(request.url);
	const baseUrl = url.origin;
	const now = new Date().toISOString().split("T")[0];

	if (!isTedixBaseDomain(url.hostname)) {
		return new Response("", {
			status: 404,
			headers: { "Content-Type": "application/xml" },
		});
	}

	const alternateLinks = getHomeAlternateLinks(new URL(baseUrl));
	const entries = supportedLocaleCodes
		.map((locale) => {
			const loc = new URL(localizeHomePath(locale), baseUrl).toString();
			const alternates = alternateLinks
				.map(
					(link) => `
    <xhtml:link rel="alternate" hreflang="${link.hreflang}" href="${link.href}" />`,
				)
				.join("");

			return `
  <url>
    <loc>${loc}</loc>
    <lastmod>${now}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>${locale === "en" ? "1.0" : "0.9"}</priority>${alternates}
  </url>`;
		})
		.join("");

	const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${entries}
</urlset>`;

	return new Response(sitemap.trim(), {
		headers: {
			"Content-Type": "application/xml",
			"Cache-Control": "public, max-age=3600",
		},
	});
};
