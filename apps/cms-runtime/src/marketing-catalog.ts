import { listPublicChatgptObservations } from "@tedix/db/queries/catalog/chatgpt-observations";
import { listPublicCatalogSitemapSlugs } from "@tedix/db/queries/catalog/sitemap-slugs";
import type { cmsDb } from "./core-store";
import { getCatalogClient } from "./marketing-api";
import type { MarketingEnv } from "./marketing-env";
import { json, logMarketingFailure } from "./marketing-http";

export async function marketingCatalogResponse(
	request: Request,
	url: URL,
	path: string,
	env: MarketingEnv,
	db: ReturnType<typeof cmsDb>,
): Promise<Response> {
	const visitor = request.headers.get("cf-connecting-ip");
	if (request.method !== "GET")
		return catalogApiResponse(url, path, env, db, visitor);
	const response = await cachedCatalogResponse(url, () =>
		catalogApiResponse(url, path, env, db, visitor),
	);
	if (path !== "/api/catalog/apps" || !response.ok) return response;
	// Cache API hits can carry the zone's longer Browser Cache TTL. Restore
	// the search policy after lookup without changing the stored edge response.
	const headers = new Headers(response.headers);
	headers.set("Cache-Control", "public, max-age=60");
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

// Public catalog reads share main D1 with the app. A visitor typing into the
// site search sends a request per keystroke and retries failures; on
// 24 Nov 2026 one visitor throttled D1 for everyone. Repeats are served from
// the edge cache (for as long as each response's Cache-Control allows) and
// identical concurrent requests share one read via a plain-data snapshot so
// each request constructs its own Response stream in its own I/O context.
type CachedCatalogSnapshot = {
	body: ArrayBuffer | null;
	status: number;
	statusText: string;
	headers: [string, string][];
};

const catalogInFlight = new Map<string, Promise<CachedCatalogSnapshot>>();

function responseFromSnapshot(snapshot: CachedCatalogSnapshot): Response {
	return new Response(snapshot.body === null ? null : snapshot.body.slice(0), {
		status: snapshot.status,
		statusText: snapshot.statusText,
		headers: snapshot.headers,
	});
}

async function cachedCatalogResponse(
	url: URL,
	build: () => Promise<Response>,
): Promise<Response> {
	const key = url.toString();
	const cache = (globalThis as { caches?: { default?: Cache } }).caches
		?.default;
	const hit = await cache?.match(key).catch(() => undefined);
	if (hit) return hit;
	let pending = catalogInFlight.get(key);
	if (!pending) {
		const run = (async (): Promise<CachedCatalogSnapshot> => {
			const response = await build();
			const body =
				response.status === 204 || response.status === 304
					? null
					: await response.arrayBuffer();
			const snapshot: CachedCatalogSnapshot = {
				body,
				status: response.status,
				statusText: response.statusText,
				headers: Array.from(response.headers.entries()),
			};
			if (response.ok) {
				await cache
					?.put(key, responseFromSnapshot(snapshot))
					.catch(() => undefined);
			}
			return snapshot;
		})();
		pending = run.finally(() => {
			if (catalogInFlight.get(key) === pending) {
				catalogInFlight.delete(key);
			}
		});
		catalogInFlight.set(key, pending);
	}
	return responseFromSnapshot(await pending);
}

function catalogSearchTerm(value: string | null): string | undefined {
	const term = value?.trim();
	return term && term.length >= 3 ? term : undefined;
}

async function catalogApiResponse(
	url: URL,
	path: string,
	env: MarketingEnv,
	db: ReturnType<typeof cmsDb>,
	visitor: string | null,
): Promise<Response> {
	const q = url.searchParams;
	try {
		if (path === "/api/catalog/discoverability") {
			const offset = Number(q.get("offset") ?? 0);
			if (!Number.isSafeInteger(offset) || offset < 0)
				return json({ error: "Invalid offset" }, 400);
			const rows = await listPublicChatgptObservations(
				db,
				env.CATALOG_FEED_NAME,
				offset,
				201,
			);
			return Response.json(
				{
					listings: rows.slice(0, 200),
					nextOffset: rows.length > 200 ? offset + 200 : null,
				},
				{
					headers: { "Cache-Control": "public, max-age=300" },
				},
			);
		}
		if (path === "/api/catalog/sitemap-slugs")
			return Response.json({ slugs: await listPublicCatalogSitemapSlugs(db) });
		const client = getCatalogClient(env);
		let result: unknown;
		switch (path) {
			case "/api/catalog/apps": {
				// One or two letters match most of the catalog; wait for a third.
				const search = catalogSearchTerm(q.get("search") || q.get("q"));
				if (search && visitor && env.CATALOG_SEARCH_RATE_LIMITER) {
					const { success } = await env.CATALOG_SEARCH_RATE_LIMITER.limit({
						key: visitor,
					});
					if (!success)
						return json(
							{ error: "Too many searches. Try again in a minute." },
							429,
						);
				}
				const oneOf = <const T extends readonly string[]>(
					key: string,
					values: T,
				): T[number] | undefined => {
					const v = q.get(key);
					return v && values.includes(v) ? (v as T[number]) : undefined;
				};
				const number = (key: string, fallback: number, max: number) => {
					const v = Number(q.get(key) ?? fallback);
					return Number.isSafeInteger(v) && v >= 0
						? Math.min(v, max)
						: fallback;
				};
				result = await client.catalog.list({
					search,
					category: q.get("category") || undefined,
					connectorType: oneOf("connectorType", [
						"MCP",
						"SERVICE",
						"FIRST_PARTY_ECOSYSTEM",
						"NATIVE",
					]),
					healthStatus: oneOf("healthStatus", [
						"healthy",
						"degraded",
						"unhealthy",
						"requires_auth",
						"blocked",
						"unsupported",
						"unknown",
					]),
					source: oneOf("source", [
						"chatgpt",
						"claude",
						"gemini",
						"copilot",
						"official",
						"tedix",
						"tedi",
						"community",
						"manual",
					]),
					sortBy: oneOf("sortBy", [
						"name",
						"sourceCreatedAt",
						"updatedAt",
						"lastSyncedAt",
						"relevance",
					]),
					sortDir: oneOf("sortDir", ["asc", "desc"]),
					hasInteractive: q.get("hasInteractive") === "true" || undefined,
					hasWrites: q.get("hasWrites") === "true" || undefined,
					limit: Math.max(1, number("limit", 24, 200)),
					offset: number("offset", 0, 1000000),
				});
				break;
			}
			case "/api/catalog/tools.json":
			case "/api/catalog/app": {
				const slug = q.get("slug");
				if (!slug || slug.length > 256)
					return json({ error: "App slug required" }, 400);
				const app = await client.catalog.getBySlug({ slug });
				if (!app) return json({ error: "App not found" }, 404);
				result = path === "/api/catalog/tools.json" ? (app.tools ?? []) : app;
				break;
			}
			case "/api/catalog/categories":
				result = await client.catalog.getCategories({});
				break;
			case "/api/catalog/stats":
				result = await client.catalog.getStats({});
				break;
			case "/api/catalog/health-summary":
				result = await client.catalog.getHealthSummary({});
				break;
			case "/api/catalog/tool-test-stats":
				result = await client.catalog.getToolTestStats({});
				break;
			default:
				return new Response("Not Found", { status: 404 });
		}
		return Response.json(result, {
			headers: { "Cache-Control": "public, max-age=60" },
		});
	} catch (error) {
		if (
			(path === "/api/catalog/app" || path === "/api/catalog/tools.json") &&
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			error.code === "NOT_FOUND"
		)
			return json({ error: "App not found" }, 404);
		logMarketingFailure("cms.marketing_catalog_unavailable", error);
		return json({ error: "Catalog temporarily unavailable" }, 503);
	}
}
