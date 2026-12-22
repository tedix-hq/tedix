import type { OrgInfo } from "./cms-org-info";
import {
	publicHostFrom,
	publicOriginFrom,
	publicPathPrefixFromOrg,
} from "./public-proxy";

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
