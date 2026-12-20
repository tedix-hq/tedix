import {
	EDGE_CACHE_EXCLUDED_PREFIXES,
	isSitemapXml,
} from "./edge-cache-headers";
import { publicAssetCacheEligible } from "./tenant-public-cache";

export const MARKETING_PAGE_CACHE_CONTROL =
	"public, s-maxage=1800, stale-while-revalidate=86400";

const PUBLIC_TEMPLATES = new Set([
	"marketing",
	"tedix",
	"blog",
	"portfolio",
	"starter",
]);

export interface PageCacheIdentity {
	siteId: string;
	slug: string;
	restoreEpoch: number;
	bundleEtag: string;
	bundleVersion: number;
	contentRevision: string;
}

export interface PageCachePolicy {
	freshSeconds: number;
	staleSeconds: number;
}

/** Anonymous GET of a public page path; HEAD and assets keep their own paths. */
export function pageCacheEligible(request: Request, pathname: string): boolean {
	return (
		request.method === "GET" &&
		publicAssetCacheEligible(request) &&
		![
			"x-tedix-cms-forwarded-user-auth",
			"x-tedix-cms-human-identity",
			"x-tedix-cms-human-assertion",
		].some((name) => request.headers.has(name)) &&
		!EDGE_CACHE_EXCLUDED_PREFIXES.some((prefix) => pathname.startsWith(prefix))
	);
}

const PUBLIC_PAGE_QUERY_PARAMS = new Set(["page", "q"]);
const APP_DIRECTORY_QUERY_PARAMS = new Set([
	...PUBLIC_PAGE_QUERY_PARAMS,
	"search",
	"category",
	"type",
	"health",
	"healthStatus",
	"source",
	"sortBy",
	"sortDir",
	"limit",
]);

export function usesPublicPageQueryAllowlist(templateSlug: string): boolean {
	return templateSlug === "tedix" || templateSlug === "marketing";
}

function publicPageUrl(url: URL, templateSlug: string): URL {
	if (!usesPublicPageQueryAllowlist(templateSlug) || !url.search) return url;
	const allowed =
		url.pathname === "/apps" || url.pathname === "/apps/"
			? APP_DIRECTORY_QUERY_PARAMS
			: PUBLIC_PAGE_QUERY_PARAMS;
	const canonical = new URL(url);
	for (const key of url.searchParams.keys()) {
		if (!allowed.has(key)) canonical.searchParams.delete(key);
	}
	canonical.searchParams.sort();
	return canonical;
}

/** Render from exactly the query and cookie inputs represented in the shared key. */
export function anonymousPageRequest(
	request: Request,
	templateSlug = "",
): Request {
	const canonical = publicPageUrl(new URL(request.url), templateSlug);
	if (canonical.href === request.url && !request.headers.has("cookie"))
		return request;
	const anonymous = new Request(canonical, request);
	anonymous.headers.delete("cookie");
	return anonymous;
}

/** Headers the parent or tenant reads to decide the public host of a page. */
const HOST_HEADERS = [
	"X-Tedix-Public-Host",
	"X-Forwarded-Host",
	"X-Original-Host",
];

export function publicPageRequestKey(
	request: Request,
	templateSlug: string,
): string {
	return JSON.stringify([
		publicPageUrl(new URL(request.url), templateSlug).href,
		HOST_HEADERS.map((name) => request.headers.get(name)),
	]);
}

export async function pageCacheKey(
	request: Request,
	tenantUrl: URL,
	identity: PageCacheIdentity,
	templateSlug = "",
): Promise<Request> {
	const url = publicPageUrl(new URL(request.url), templateSlug);
	const material = JSON.stringify([
		url.host,
		url.pathname,
		url.search,
		publicPageUrl(tenantUrl, templateSlug).href,
		HOST_HEADERS.map((name) => request.headers.get(name)),
		identity.siteId,
		identity.slug,
		identity.restoreEpoch,
		identity.bundleVersion,
		identity.bundleEtag,
		identity.contentRevision,
		...(usesPublicPageQueryAllowlist(templateSlug)
			? ["marketing-query-v1"]
			: []),
	]);
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(material),
	);
	const hex = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return new Request(
		`https://${url.host}/_tedix/page-cache/${identity.slug}/${hex}`,
		{ method: "GET" },
	);
}

function directiveSeconds(
	directives: string[],
	name: string,
): number | undefined {
	const directive = directives.find((value) => value.startsWith(`${name}=`));
	if (!directive) return undefined;
	const seconds = Number.parseInt(directive.slice(name.length + 1), 10);
	return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

/** The policy a tenant page response declares, or null when it is not shareable. */
export function pageCachePolicy(
	response: Response,
	templateSlug: string,
	pathname = "",
): PageCachePolicy | null {
	if (response.status !== 200) return null;
	if (
		!isSitemapXml(pathname, response.headers) &&
		!["text/html", "text/plain"].some((type) =>
			(response.headers.get("content-type") ?? "").startsWith(type),
		)
	)
		return null;
	if (response.headers.has("set-cookie")) return null;
	if ((response.headers.get("vary") ?? "").includes("*")) return null;
	const declared =
		response.headers.get("cache-control") ??
		(PUBLIC_TEMPLATES.has(templateSlug) &&
		(response.headers.get("content-type") ?? "").startsWith("text/html")
			? MARKETING_PAGE_CACHE_CONTROL
			: null);
	if (!declared) return null;
	const directives = declared
		.toLowerCase()
		.split(",")
		.map((value) => value.trim());
	if (
		!directives.includes("public") ||
		directives.some((value) =>
			["private", "no-store", "no-cache"].includes(value.split("=")[0]!),
		)
	)
		return null;
	const freshSeconds =
		directiveSeconds(directives, "s-maxage") ??
		directiveSeconds(directives, "max-age");
	if (!freshSeconds) return null;
	return {
		freshSeconds,
		staleSeconds: directiveSeconds(directives, "stale-while-revalidate") ?? 0,
	};
}
