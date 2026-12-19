import type { OrgInfo } from "./cms-org-info";
import {
	publicHostFrom,
	publicOriginFrom,
	publicPathPrefixFromOrg,
} from "./public-proxy";

export function patchReverseProxyHtml(html: string, org: OrgInfo): string {
	const prefix = publicPathPrefixFromOrg(org);
	if (!prefix) return html;
	const publicOrigin = publicOriginFrom(org.publicSiteUrl);

	let patched = html
		.replaceAll('href="/"', `href="${prefix}/"`)
		.replaceAll("href='/'", `href='${prefix}/'`);

	for (const route of ["posts", "category", "tag"]) {
		const prefixedRoute =
			route === "posts" ? `${prefix}/` : `${prefix}/${route}/`;
		patched = patched
			.replaceAll(`href="/${route}/`, `href="${prefixedRoute}`)
			.replaceAll(`href='/${route}/`, `href='${prefixedRoute}`);
	}

	for (const file of ["rss.xml", "sitemap.xml", "llms.txt"]) {
		patched = patched
			.replaceAll(`href="/${file}`, `href="${prefix}/${file}`)
			.replaceAll(`href='/${file}`, `href='${prefix}/${file}`);
	}

	for (const assetPath of ["_astro", "_emdash/api/media", "_tedix"]) {
		patched = patched
			.replaceAll(`href="/${assetPath}/`, `href="${prefix}/${assetPath}/`)
			.replaceAll(`href='/${assetPath}/`, `href='${prefix}/${assetPath}/`)
			.replaceAll(`src="/${assetPath}/`, `src="${prefix}/${assetPath}/`)
			.replaceAll(`src='/${assetPath}/`, `src='${prefix}/${assetPath}/`)
			.replaceAll(`srcset="/${assetPath}/`, `srcset="${prefix}/${assetPath}/`)
			.replaceAll(`srcset='/${assetPath}/`, `srcset='${prefix}/${assetPath}/`)
			.replaceAll(
				`component-url="/${assetPath}/`,
				`component-url="${prefix}/${assetPath}/`,
			)
			.replaceAll(
				`component-url='/${assetPath}/`,
				`component-url='${prefix}/${assetPath}/`,
			)
			.replaceAll(
				`renderer-url="/${assetPath}/`,
				`renderer-url="${prefix}/${assetPath}/`,
			)
			.replaceAll(
				`renderer-url='/${assetPath}/`,
				`renderer-url='${prefix}/${assetPath}/`,
			)
			.replaceAll(`url("/${assetPath}/`, `url("${prefix}/${assetPath}/`)
			.replaceAll(`url('/${assetPath}/`, `url('${prefix}/${assetPath}/`);
		if (publicOrigin) {
			patched = patched
				.replaceAll(
					`${publicOrigin}/${assetPath}/`,
					`${publicOrigin}${prefix}/${assetPath}/`,
				)
				.replaceAll(
					`href="${publicOrigin}/${assetPath}/`,
					`href="${publicOrigin}${prefix}/${assetPath}/`,
				)
				.replaceAll(
					`href='${publicOrigin}/${assetPath}/`,
					`href='${publicOrigin}${prefix}/${assetPath}/`,
				)
				.replaceAll(
					`src="${publicOrigin}/${assetPath}/`,
					`src="${publicOrigin}${prefix}/${assetPath}/`,
				)
				.replaceAll(
					`src='${publicOrigin}/${assetPath}/`,
					`src='${publicOrigin}${prefix}/${assetPath}/`,
				)
				.replaceAll(
					`srcset="${publicOrigin}/${assetPath}/`,
					`srcset="${publicOrigin}${prefix}/${assetPath}/`,
				)
				.replaceAll(
					`srcset='${publicOrigin}/${assetPath}/`,
					`srcset='${publicOrigin}${prefix}/${assetPath}/`,
				)
				.replaceAll(
					`component-url="${publicOrigin}/${assetPath}/`,
					`component-url="${publicOrigin}${prefix}/${assetPath}/`,
				)
				.replaceAll(
					`component-url='${publicOrigin}/${assetPath}/`,
					`component-url='${publicOrigin}${prefix}/${assetPath}/`,
				)
				.replaceAll(
					`renderer-url="${publicOrigin}/${assetPath}/`,
					`renderer-url="${publicOrigin}${prefix}/${assetPath}/`,
				)
				.replaceAll(
					`renderer-url='${publicOrigin}/${assetPath}/`,
					`renderer-url='${publicOrigin}${prefix}/${assetPath}/`,
				)
				.replaceAll(
					`url("${publicOrigin}/${assetPath}/`,
					`url("${publicOrigin}${prefix}/${assetPath}/`,
				)
				.replaceAll(
					`url('${publicOrigin}/${assetPath}/`,
					`url('${publicOrigin}${prefix}/${assetPath}/`,
				);
		}
	}

	// Astro's transform endpoint has a query immediately after its route.
	// Prefix only root-relative/public-origin references; leave already-prefixed
	// links and unrelated hostnames alone.
	patched = patched
		.replaceAll('="/_image?', `="${prefix}/_image?`)
		.replaceAll("='/_image?", `='${prefix}/_image?`)
		.replaceAll(" /_image?", ` ${prefix}/_image?`);
	if (publicOrigin)
		patched = patched.replaceAll(
			`${publicOrigin}/_image?`,
			`${publicOrigin}${prefix}/_image?`,
		);

	if (publicOrigin) {
		patched = patched
			.replaceAll(
				`rel="canonical" href="${publicOrigin}"`,
				`rel="canonical" href="${publicOrigin}${prefix}/"`,
			)
			.replaceAll(
				`rel='canonical' href='${publicOrigin}'`,
				`rel='canonical' href='${publicOrigin}${prefix}/'`,
			);
		for (const file of [
			"rss.xml",
			"sitemap.xml",
			"sitemap-posts.xml",
			"llms.txt",
		]) {
			patched = patched.replaceAll(
				`${publicOrigin}/${file}`,
				`${publicOrigin}${prefix}/${file}`,
			);
		}
		patched = patched
			.replaceAll(
				`${publicOrigin}/_emdash/admin`,
				`${publicOrigin}${prefix}/_emdash/admin`,
			)
			.replaceAll(
				'parsed.pathname.startsWith("/_emdash/admin")',
				`(parsed.pathname.startsWith("/_emdash/admin") || parsed.pathname.startsWith("${prefix}/_emdash/admin"))`,
			)
			.replaceAll(
				'new URL("/_emdash/admin", window.location.origin)',
				`new URL("${prefix}/_emdash/admin", window.location.origin)`,
			);
	}

	return patched;
}

// Theme layouts written before the hot stylesheet was retired on 8 Dec 2026
// still link to /_tedix/theme.css, which now returns 404.
const RETIRED_HOT_THEME_LINK =
	/[ \t]*<link\b[^>]*\bdata-tedix-hot-theme\b[^>]*>\r?\n?/gi;

export function dropRetiredHotThemeLink(html: string): string {
	return html.includes("data-tedix-hot-theme")
		? html.replace(RETIRED_HOT_THEME_LINK, "")
		: html;
}

export async function withLeadAttribution(
	html: string,
	requestUrl: URL,
	pathname: string,
): Promise<Uint8Array<ArrayBuffer>> {
	const attribution: Record<string, string> = {};
	for (const key of [
		"utm_source",
		"utm_medium",
		"utm_campaign",
		"utm_term",
		"utm_content",
		"gclid",
		"fbclid",
	]) {
		const value = requestUrl.searchParams.get(key);
		if (value) attribution[key] = value.slice(0, 200);
	}
	if (
		!Object.keys(attribution).length ||
		!html.includes("data-native-lead-attribution")
	)
		return new TextEncoder().encode(html);
	const escaped = JSON.stringify({ source: pathname, ...attribution })
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
	const response = new HTMLRewriter()
		.on("[data-native-lead-attribution]", {
			element(element) {
				element.setAttribute("data-native-lead-attribution", escaped);
			},
		})
		.transform(new Response(html));
	return new Uint8Array(await response.arrayBuffer());
}

export function patchReverseProxyLocation(
	location: string | null,
	org: OrgInfo,
): string | null {
	const prefix = publicPathPrefixFromOrg(org);
	const publicOrigin = publicOriginFrom(org.publicSiteUrl);
	const publicHost = publicHostFrom(org.publicSiteUrl);
	if (!location || !prefix || !publicOrigin || !publicHost) return location;

	const isRootRelativeLocation = location.startsWith("/");
	let target: URL;
	try {
		target = new URL(location, publicOrigin);
	} catch {
		return location;
	}

	// authz: public — not a route: redirect Location prefix rewrite helper.
	if (
		isRootRelativeLocation &&
		target.host === publicHost &&
		target.pathname.startsWith(`${prefix}/`) &&
		!target.pathname.startsWith(`${prefix}/_emdash/`)
	) {
		return target.toString();
	}

	if (target.host !== publicHost || target.pathname.startsWith(`${prefix}/`)) {
		return location;
	}

	const shouldPrefix =
		target.pathname === "/" ||
		target.pathname.startsWith("/_emdash/") ||
		target.pathname.startsWith("/_astro/") ||
		target.pathname.startsWith("/posts/") ||
		target.pathname.startsWith("/category/") ||
		target.pathname.startsWith("/tag/") ||
		["/rss.xml", "/sitemap.xml", "/llms.txt"].includes(target.pathname);

	if (!shouldPrefix) return location;

	// authz: public — not a route: redirect Location prefix rewrite helper.
	if (target.pathname === "/" || target.pathname === "/posts/") {
		target.pathname = `${prefix}/`;
	} else if (target.pathname.startsWith("/posts/")) {
		target.pathname = `${prefix}/${target.pathname.slice("/posts/".length)}`;
	} else {
		target.pathname = `${prefix}${target.pathname}`;
	}
	return target.toString();
}
