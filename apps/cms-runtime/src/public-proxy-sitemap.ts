import type { OrgInfo } from "./cms-org-info";
import type { MarketingEnv } from "./marketing-env";
import { isMarketingHost } from "./marketing-legacy-routing";

/** Match sitemap paths to each site's canonical slash convention. */
export function canonicalizeSitemapUrls(
	xml: string,
	trailingSlash = true,
	nativeCanonicals = false,
): string {
	// Canonical-aware Emdash owns each entry URL, including mixed slash conventions.
	if (nativeCanonicals) return xml;
	if (!xml.includes("<urlset") && !xml.includes("<sitemapindex")) return xml;

	const withTrailingSlash = (rawUrl: string): string => {
		let url: URL;
		try {
			url = new URL(rawUrl);
		} catch {
			return rawUrl;
		}
		if (!trailingSlash) {
			url.pathname = url.pathname.replace(/\/+$/, "") || "/";
			return url.toString();
		}
		// authz: public — not a route: sitemap <loc> trailing-slash rewrite helper.
		if (url.pathname.endsWith("/")) return rawUrl;
		const lastSegment = url.pathname.split("/").pop() ?? "";
		if (lastSegment === "" || lastSegment.includes(".")) return rawUrl;
		url.pathname = `${url.pathname}/`;
		return url.toString();
	};

	return xml
		.replace(
			/<loc>([^<]+)<\/loc>/g,
			(_match, url: string) => `<loc>${withTrailingSlash(url.trim())}</loc>`,
		)
		.replace(
			/href="([^"]+)"/g,
			(_match, url: string) => `href="${withTrailingSlash(url.trim())}"`,
		);
}

/** A site can explicitly retain its established canonical URL convention. */
export function sitemapUsesTrailingSlash(
	site: Pick<
		OrgInfo,
		"templateSlug" | "publicSiteUrl" | "sitemapTrailingSlash"
	>,
	env: Pick<MarketingEnv, "MARKETING_DOMAINS">,
): boolean {
	const hostname = new URL(site.publicSiteUrl).hostname;
	if (typeof site.sitemapTrailingSlash === "boolean")
		return site.sitemapTrailingSlash;
	return site.templateSlug !== "marketing" && !isMarketingHost(hostname, env);
}
