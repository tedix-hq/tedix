import { createTelemetryWriter } from "@tedix/worker-kit/telemetry";
import { isSitemapXml } from "./edge-cache-headers";
import {
	NATIVE_PAGE_HEADER,
	PAGE_REVISION_HEADER,
	pageRevisionFingerprint,
	type PageCacheRevisions,
} from "./native-page-cache";
import {
	pageCachePolicy,
	type PageCachePolicy,
} from "./tenant-page-cache-eligibility";

export {
	anonymousPageRequest,
	MARKETING_PAGE_CACHE_CONTROL,
	pageCacheEligible,
	pageCacheKey,
	pageCachePolicy,
	publicPageRequestKey,
	usesPublicPageQueryAllowlist,
	type PageCacheIdentity,
	type PageCachePolicy,
} from "./tenant-page-cache-eligibility";

/**
 * Parent-side cache for anonymous tenant HTML pages.
 *
 * Every tenant page render costs a dozen sequential tenant-database round
 * trips (2-3 s from a distant colo). This cache lives inside the Worker, in the
 * Cache API, under a key built from the resolved tenant, never from the bare
 * URL. Workers Cache keys omit the hostname, which is how responses once
 * crossed tenant boundaries; this key names the host, site, slug, restore
 * epoch, bundle and shared-content revision explicitly.
 *
 * A page is stored only when the tenant declares a public policy or, for
 * canonical-template HTML without any policy, under the public page default.
 * Stored copies carry a revision fingerprint checked before every hit.
 * Native pages can survive body edits to other entries; undeclared content
 * dependencies and shared-field changes retain site-wide invalidation.
 */
export const PAGE_CACHE_REASON_HEADER = "X-Tedix-Page-Cache-Reason";

const CACHED_AT_HEADER = "X-Tedix-Page-Cached-At";
const FRESH_FOR_HEADER = "X-Tedix-Page-Fresh-For";
const ORIGINAL_POLICY_HEADER = "X-Tedix-Page-Original-Cache-Control";
export const PAGE_CACHE_STATUS_HEADER = "X-Tedix-Page-Cache";

const REFRESH_RESERVATION_MS = 60_000;
const MAX_REFRESH_RESERVATIONS = 256;
interface RefreshReservation {
	expiresAt: number;
	coalescedRequests: number;
}
// Only scalar coordination metadata crosses requests, never refresh I/O or responses.
const refreshReservations = new Map<string, RefreshReservation>();
const writeRefreshDiagnostic = createTelemetryWriter("cms.page_cache.refresh");

function reserveRefresh(
	key: string,
	now: number,
): RefreshReservation | undefined {
	for (const [reservedKey, reservation] of refreshReservations) {
		if (reservation.expiresAt <= now) refreshReservations.delete(reservedKey);
	}
	const active = refreshReservations.get(key);
	if (active) {
		active.coalescedRequests++;
		return;
	}
	const reservation = {
		expiresAt: now + REFRESH_RESERVATION_MS,
		coalescedRequests: 0,
	};
	// At capacity, retain the old refresh behavior without evicting active owners.
	if (refreshReservations.size < MAX_REFRESH_RESERVATIONS)
		refreshReservations.set(key, reservation);
	return reservation;
}

/** A stored copy that expires from the Cache API at the end of its stale window. */
export function pageCacheEntry(
	response: Response,
	policy: PageCachePolicy,
	now: number,
	pathname = "",
): Response {
	const headers = new Headers(response.headers);
	headers.delete(ORIGINAL_POLICY_HEADER);
	const declared = headers.get("Cache-Control");
	if (declared && isSitemapXml(pathname, headers))
		headers.set(ORIGINAL_POLICY_HEADER, declared);
	headers.set(
		"Cache-Control",
		`public, max-age=${policy.freshSeconds + policy.staleSeconds}`,
	);
	headers.set(CACHED_AT_HEADER, String(now));
	headers.set(FRESH_FOR_HEADER, String(policy.freshSeconds));
	headers.delete("Server-Timing");
	// Upstream cache age must not make a newly rendered entry expire early.
	for (const name of ["Age", "Date", "Expires"]) headers.delete(name);
	return new Response(response.body, { status: 200, headers });
}

/** Strip storage bookkeeping and report whether the copy is still fresh. */
export function pageCacheHit(
	cached: Response,
	now: number,
): { response: Response; fresh: boolean } {
	const cachedAt = Number(cached.headers.get(CACHED_AT_HEADER));
	const freshFor = Number(cached.headers.get(FRESH_FOR_HEADER));
	const fresh =
		Number.isFinite(cachedAt) &&
		Number.isFinite(freshFor) &&
		now - cachedAt <= freshFor * 1000;
	const headers = new Headers(cached.headers);
	headers.delete(CACHED_AT_HEADER);
	headers.delete(FRESH_FOR_HEADER);
	headers.delete(NATIVE_PAGE_HEADER);
	headers.delete(PAGE_REVISION_HEADER);
	headers.delete("Cache-Control");
	const declared = headers.get(ORIGINAL_POLICY_HEADER);
	headers.delete(ORIGINAL_POLICY_HEADER);
	if (declared) headers.set("Cache-Control", declared);
	headers.delete("cf-cache-status");
	headers.set(PAGE_CACHE_STATUS_HEADER, fresh ? "HIT" : "STALE");
	headers.set(PAGE_CACHE_REASON_HEADER, fresh ? "fresh" : "stale-refresh");
	return {
		response: new Response(cached.body, { status: 200, headers }),
		fresh,
	};
}

export async function matchTenantPage(
	cache: Cache,
	key: Request,
	revisions?: PageCacheRevisions,
): Promise<Response | undefined> {
	try {
		const cached = await cache.match(key);
		if (
			cached &&
			revisions &&
			cached.headers.get(PAGE_REVISION_HEADER) !==
				pageRevisionFingerprint(cached.headers, revisions)
		) {
			await cached.body?.cancel();
			return;
		}
		return cached;
	} catch (error) {
		console.error("[cms-runtime] page cache lookup failed", error);
	}
}

/**
 * Serve a tenant page through the cache. A stale copy is answered at once and
 * refreshed after the response; a miss renders inline and stores the result
 * only when the tenant's response declares a shareable policy.
 */
export async function cachedTenantPage(args: {
	cache: Cache;
	key: Request;
	templateSlug: string;
	pathname: string;
	waitUntil: (promise: Promise<unknown>) => void;
	render: () => Promise<Response>;
	now?: () => number;
	revisions?: PageCacheRevisions;
}): Promise<Response> {
	const now = args.now ?? Date.now;
	const store = async (rendered: Response) => {
		const policy = pageCachePolicy(rendered, args.templateSlug, args.pathname);
		const headers = new Headers(rendered.headers);
		headers.delete(NATIVE_PAGE_HEADER);
		headers.delete(PAGE_REVISION_HEADER);
		headers.delete(ORIGINAL_POLICY_HEADER);
		headers.set(PAGE_CACHE_STATUS_HEADER, policy ? "MISS" : "BYPASS");
		headers.set(
			PAGE_CACHE_REASON_HEADER,
			policy ? "not-in-cache" : "response-not-shareable",
		);
		if (!policy || !rendered.body)
			return {
				response: new Response(rendered.body, {
					status: rendered.status,
					statusText: rendered.statusText,
					headers,
				}),
				stored: undefined,
			};
		const [client, stored] = rendered.body.tee();
		const storedHeaders = new Headers(rendered.headers);
		if (args.templateSlug !== "tedix") storedHeaders.delete(NATIVE_PAGE_HEADER);
		if (args.revisions)
			storedHeaders.set(
				PAGE_REVISION_HEADER,
				pageRevisionFingerprint(storedHeaders, args.revisions),
			);
		const pending = args.cache
			.put(
				args.key,
				pageCacheEntry(
					new Response(stored, { status: 200, headers: storedHeaders }),
					policy,
					now(),
					args.pathname,
				),
			)
			.then(
				() => true,
				(error) => {
					console.error("[cms-runtime] page cache store failed", error);
					return false;
				},
			);
		args.waitUntil(pending);
		return {
			response: new Response(client, { status: 200, headers }),
			stored: pending,
		};
	};

	const cached = await matchTenantPage(args.cache, args.key, args.revisions);
	if (cached) {
		const hit = pageCacheHit(cached, now());
		if (!hit.fresh) {
			const key = args.key.url;
			const reservation = reserveRefresh(key, now());
			if (reservation)
				args.waitUntil(
					(async () => {
						let outcome: "completed" | "failed" = "failed";
						try {
							const { response, stored } = await store(await args.render());
							const [cancelled, written] = await Promise.allSettled([
								Promise.resolve().then(() => response.body?.cancel()),
								stored,
							]);
							if (cancelled.status === "rejected") throw cancelled.reason;
							if (written.status === "fulfilled" && written.value !== false)
								outcome = "completed";
						} catch (error) {
							console.error("[cms-runtime] page cache refresh failed", error);
						} finally {
							if (refreshReservations.get(key) === reservation)
								refreshReservations.delete(key);
							if (reservation.coalescedRequests > 0)
								writeRefreshDiagnostic(() =>
									console.info({
										event: "cms.page_cache.refresh_coalesced",
										outcome,
										coalescedRequests: reservation.coalescedRequests,
									}),
								);
						}
					})(),
				);
		}
		return hit.response;
	}
	return (await store(await args.render())).response;
}
