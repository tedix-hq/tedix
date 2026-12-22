import type { OrgInfo } from "./cms-org-info";
import { publicOriginFrom, publicPathPrefixFromOrg } from "./public-proxy";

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
