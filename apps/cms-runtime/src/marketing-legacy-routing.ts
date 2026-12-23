import type { SiteRoutingPolicy } from "@tedix/api-contract/schemas/site-routing";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { MarketingEnv } from "./marketing-env";

const LEGACY_POST_PATH = /^\/posts\/([^/]+)\/?$/;

export function isMarketingHost(
	host: string,
	env: Pick<MarketingEnv, "MARKETING_DOMAINS">,
): boolean {
	return (env.MARKETING_DOMAINS ?? "")
		.split(",")
		.map((s) => s.trim())
		.includes(host);
}

export function redirectLegacyMarketingBlog(
	request: Request,
	url: URL,
): Response {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response("Method Not Allowed", {
			status: 405,
			headers: { Allow: "GET, HEAD" },
		});
	}

	const { pathname, search } = url;
	let targetPath = `/blog${pathname}`;
	const post = pathname.match(LEGACY_POST_PATH)?.[1];
	if (pathname === "/posts" || pathname === "/posts/" || pathname === "/blog") {
		targetPath = "/blog/";
	} else if (post) {
		targetPath = `/blog/${post}`;
	} else if (pathname.startsWith("/blog/")) {
		targetPath = pathname.replace(/^(\/blog\/[^/]+)\/$/, "$1");
	} else if (pathname === "/rss.xml" || pathname === "/robots.txt") {
		targetPath = pathname;
	} else if (pathname === "/sitemap.xml" || pathname === "/sitemap-posts.xml") {
		targetPath = "/sitemap-posts.xml";
	}

	const target = new URL("https://tedix.dev");
	target.pathname = targetPath;
	target.search = search;
	return new Response(null, {
		status: 301,
		headers: { Location: target.href },
	});
}

function legacyBlogMediaRedirect(
	request: Request,
	url: URL,
	policy: SiteRoutingPolicy | null,
): Response | null {
	if (request.method !== "GET" && request.method !== "HEAD") return null;
	const route = policy?.legacyBlogs.find(
		(entry) => entry.sourceHost === url.hostname,
	);
	const target =
		route && Object.hasOwn(route.mediaTargets, url.pathname)
			? route.mediaTargets[url.pathname]
			: undefined;
	if (!route || !target) return null;
	return new Response(null, {
		status: 301,
		headers: {
			Location: `${route.targetOrigin}${target}`,
			"Cache-Control": "public, max-age=86400",
		},
	});
}

async function retainedMediaResponse(
	request: Request,
	env: MarketingEnv,
	policy: SiteRoutingPolicy | null,
): Promise<Response | null> {
	const url = new URL(request.url);
	const media = policy?.retainedMedia.find(
		(entry) => entry.host === url.hostname && entry.path === url.pathname,
	);
	if (!media) return null;
	if (request.method !== "GET" && request.method !== "HEAD")
		return new Response("Method Not Allowed", {
			status: 405,
			headers: { Allow: "GET, HEAD" },
		});
	const object = await env.TENANT_BUNDLES.get(media.key);
	if (!object) return new Response("Media unavailable", { status: 503 });
	const bytes = await object.arrayBuffer();
	if ((await sha256Hex(bytes)) !== media.sha256)
		return new Response("Media integrity check failed", { status: 503 });
	return new Response(request.method === "HEAD" ? null : bytes, {
		headers: {
			"Content-Type": media.contentType,
			"Content-Length": String(bytes.byteLength),
			"Cache-Control": "public, max-age=31536000, immutable",
			"X-Content-Type-Options": "nosniff",
		},
	});
}

function legacyBlogRedirect(
	url: URL,
	policy: SiteRoutingPolicy | null,
): Response | null {
	const route = policy?.legacyBlogs.find(
		(entry) => entry.sourceHost === url.hostname,
	);
	if (!route || url.pathname.startsWith("/_emdash/")) return null;
	const slug = url.pathname.match(LEGACY_POST_PATH)?.[1];
	const target =
		url.pathname === "/rss.xml"
			? route.feedPath
			: slug && Object.hasOwn(route.postTargets, slug)
				? `${route.indexPath}/${route.postTargets[slug]}`
				: route.indexPath;
	return new Response(null, {
		status: 301,
		headers: {
			Location: `${route.targetOrigin}${target}`,
			"Cache-Control": "public, max-age=86400",
		},
	});
}

export async function legacyMarketingResponse(
	request: Request,
	url: URL,
	env: MarketingEnv,
	policy: SiteRoutingPolicy | null,
): Promise<Response | null> {
	return (
		(await retainedMediaResponse(request, env, policy)) ??
		legacyBlogMediaRedirect(request, url, policy) ??
		legacyBlogRedirect(url, policy)
	);
}
