import type { OrgInfo } from "./cms-org-info";
import type { Env } from "./env";
import { isMarketingHost } from "./marketing-legacy-routing";
import { effectiveRequestHost, extractSlug } from "./public-proxy-hosts";

export function publicHostFrom(publicSiteUrl: string): string | null {
	try {
		return new URL(publicSiteUrl).host;
	} catch {
		return null;
	}
}

export function publicOriginFrom(publicSiteUrl: string): string | null {
	try {
		return new URL(publicSiteUrl).origin;
	} catch {
		return null;
	}
}

export function publicPathPrefixFromOrg(org: OrgInfo): string | null {
	return org.publicPathPrefix;
}

function isPublicInfrastructurePath(pathname: string): boolean {
	return (
		pathname.startsWith("/_astro/") ||
		pathname.startsWith("/_emdash/") ||
		pathname.startsWith("/_tedix/") ||
		// Astro's default image-transform endpoint. Same category as /_astro/:
		// infrastructure, not user content, so it must not be prefix-rewritten
		// for reverse-proxied tenants — the parent-level interception in
		// imageTransformResponse() checks the unprefixed pathname.
		pathname === "/_image" ||
		pathname.startsWith("/api/") ||
		pathname === "/favicon.ico" ||
		pathname === "/robots.txt" ||
		pathname === "/rss.xml" ||
		pathname === "/llms.txt" ||
		pathname === "/sitemap.xml" ||
		/^\/sitemap-[^/]+\.xml$/.test(pathname)
	);
}

function publicUrlFrom(publicSiteUrl: string): URL | null {
	try {
		return new URL(publicSiteUrl);
	} catch {
		return null;
	}
}

function hostMatchesPublicSite(
	request: Request,
	requestUrl: URL,
	org: OrgInfo,
): boolean {
	const publicHost = publicHostFrom(org.publicSiteUrl);
	if (!publicHost) return false;
	return (
		effectiveRequestHost(request, requestUrl.host).toLowerCase() === publicHost
	);
}

function pathMatchesPublicPrefix(requestUrl: URL, org: OrgInfo): boolean {
	const prefix = publicPathPrefixFromOrg(org);
	if (!prefix) return false;
	return (
		requestUrl.pathname === prefix ||
		requestUrl.pathname.startsWith(`${prefix}/`)
	);
}

function publicProxyRequest(
	request: Request,
	rewrittenUrl: URL,
	publicHost: string,
): Request {
	const headers = new Headers(request.headers);
	headers.set("X-Tedix-Public-Host", publicHost);
	return new Request(rewrittenUrl, {
		body: request.body,
		headers,
		method: request.method,
		redirect: request.redirect,
	});
}

export function normalizePublicProxyRequest(
	request: Request,
	requestUrl: URL,
	org: OrgInfo,
): { request: Request; url: URL } {
	const publicUrl = publicUrlFrom(org.publicSiteUrl);
	const prefix = publicPathPrefixFromOrg(org);
	const publicHostMatch =
		publicUrl !== null && hostMatchesPublicSite(request, requestUrl, org);
	if (
		!publicUrl ||
		(!publicHostMatch && !pathMatchesPublicPrefix(requestUrl, org))
	) {
		return { request, url: requestUrl };
	}

	const rewrittenUrl = new URL(requestUrl);
	rewrittenUrl.protocol = publicUrl.protocol;
	rewrittenUrl.host = publicUrl.host;

	if (!prefix)
		return {
			request: publicProxyRequest(request, rewrittenUrl, publicUrl.host),
			url: rewrittenUrl,
		};

	const hasPrefix =
		requestUrl.pathname === prefix ||
		requestUrl.pathname.startsWith(`${prefix}/`);

	if (
		publicHostMatch &&
		!hasPrefix &&
		!isPublicInfrastructurePath(requestUrl.pathname)
	) {
		if (requestUrl.pathname !== "/") {
			rewrittenUrl.pathname = `${prefix}${requestUrl.pathname}`;
		}
		return {
			request: publicProxyRequest(request, rewrittenUrl, publicUrl.host),
			url: rewrittenUrl,
		};
	}

	if (hasPrefix) {
		const unprefixedPath =
			requestUrl.pathname === prefix
				? "/"
				: requestUrl.pathname.slice(prefix.length) || "/";
		if (unprefixedPath !== "/" && isPublicInfrastructurePath(unprefixedPath)) {
			rewrittenUrl.pathname = unprefixedPath;
		}
	}
	return {
		request: publicProxyRequest(request, rewrittenUrl, publicUrl.host),
		url: rewrittenUrl,
	};
}

function shouldNoindexOrigin(requestHost: string, org: OrgInfo): boolean {
	const publicHost = publicHostFrom(org.publicSiteUrl);
	return publicHost !== null && requestHost !== publicHost;
}

export function canonicalPublicUrl(
	org: OrgInfo,
	pathname: string,
	search = "",
): string | null {
	const publicUrl = publicUrlFrom(org.publicSiteUrl);
	if (!publicUrl) return null;

	const target = new URL(publicUrl.origin);
	const prefix = publicPathPrefixFromOrg(org);
	let targetPath = pathname || "/";
	if (prefix) {
		if (targetPath === "/posts" || targetPath === "/posts/") {
			targetPath = `${prefix}/`;
		} else if (targetPath.startsWith("/posts/")) {
			const rest = targetPath
				.slice("/posts/".length)
				.replace(/^\/+/, "")
				.replace(/\/+$/, "");
			targetPath = rest ? `${prefix}/${rest}` : `${prefix}/`;
		}
		const hasPrefix =
			targetPath === prefix || targetPath.startsWith(`${prefix}/`);
		const shouldPrefix =
			!hasPrefix &&
			(targetPath === "/" ||
				targetPath.startsWith("/posts/") ||
				targetPath.startsWith("/category/") ||
				targetPath.startsWith("/tag/") ||
				[
					"/rss.xml",
					"/sitemap.xml",
					"/sitemap-posts.xml",
					"/llms.txt",
				].includes(targetPath));
		if (shouldPrefix) {
			targetPath = targetPath === "/" ? `${prefix}/` : `${prefix}${targetPath}`;
		}
	}
	target.pathname = targetPath;
	target.search = search;
	return target.toString();
}

export function shouldRedirectCmsOriginRequest(
	request: Request,
	requestUrl: URL,
	env: Env,
	org: OrgInfo,
): boolean {
	if (request.method !== "GET" && request.method !== "HEAD") return false;
	// Emdash validates _preview itself. Let its signed preview reach the tenant
	// origin, including `/`, before the public canonical redirect runs.
	if (requestUrl.searchParams.has("_preview")) return false;
	const requestHost = effectiveRequestHost(
		request,
		requestUrl.host,
	).toLowerCase();
	const publicHost = publicHostFrom(org.publicSiteUrl)?.toLowerCase();
	if (!publicHost || requestHost === publicHost) return false;
	return (
		extractSlug(requestUrl.hostname, env.ENVIRONMENT) !== null ||
		(isMarketingHost(requestUrl.hostname, env) &&
			org.slug === env.MARKETING_SITE_SLUG)
	);
}

/**
 * Tenant templates answer an unknown path with `Astro.redirect("/404")`. Serve
 * that page in place instead, so a missing URL returns a real 404 rather than
 * a 302 to a 404 page that crawlers and link checkers read as a redirect.
 */
export function isSoftNotFound(response: Response, request: Request): boolean {
	if (request.method !== "GET" && request.method !== "HEAD") return false;
	if (response.status < 300 || response.status >= 400) return false;
	const location = response.headers.get("location");
	if (!location) return false;
	const target = new URL(location, request.url);
	return (
		target.origin === new URL(request.url).origin && target.pathname === "/404"
	);
}

export function isOriginRedirectablePath(pathname: string): boolean {
	return (
		pathname === "/" ||
		pathname.startsWith("/posts/") ||
		pathname.startsWith("/category/") ||
		pathname.startsWith("/tag/") ||
		["/rss.xml", "/sitemap.xml", "/sitemap-posts.xml", "/llms.txt"].includes(
			pathname,
		)
	);
}

export function originRobotsResponse(org: OrgInfo): Response {
	const sitemapUrl = canonicalPublicUrl(org, "/sitemap.xml");
	const body = [
		"User-agent: *",
		"Disallow: /",
		sitemapUrl ? `Sitemap: ${sitemapUrl}` : null,
		"",
	]
		.filter((line): line is string => line !== null)
		.join("\n");
	return new Response(body, {
		status: 200,
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "public, max-age=3600",
			"X-Robots-Tag": "noindex, nofollow",
		},
	});
}

const SVG_MEDIA_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

function imageContentTypeFromPath(pathname: string): string | null {
	const ext = pathname.split(".").pop()?.toLowerCase();
	switch (ext) {
		case "svg":
			return "image/svg+xml";
		case "png":
			return "image/png";
		case "jpg":
		case "jpeg":
			return "image/jpeg";
		case "webp":
			return "image/webp";
		case "gif":
			return "image/gif";
		case "ico":
			return "image/x-icon";
		case "avif":
			return "image/avif";
		default:
			return null;
	}
}

export function applyEdgeResponseHeaders(
	response: Response,
	requestHost: string,
	org: OrgInfo,
	pathname: string,
): Response {
	const headers = new Headers(response.headers);
	let changed = false;

	if (shouldNoindexOrigin(requestHost, org)) {
		headers.set("X-Robots-Tag", "noindex, nofollow");
		changed = true;
	}

	// authz: public — not a route: response header fix-up for media file responses.
	if (pathname.startsWith("/_emdash/api/media/file/")) {
		const imageContentType = imageContentTypeFromPath(pathname);
		if (imageContentType) {
			headers.set("Content-Type", imageContentType);
			headers.delete("Content-Disposition");
			// An SVG can carry script and this origin also serves the admin, so
			// it stays sandboxed when opened directly; `<img>` use is unaffected.
			if (imageContentType === "image/svg+xml")
				headers.set("Content-Security-Policy", SVG_MEDIA_CSP);
			else headers.delete("Content-Security-Policy");
			headers.set("X-Content-Type-Options", "nosniff");
			changed = true;
		}
	}

	if (!changed) return response;

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}
