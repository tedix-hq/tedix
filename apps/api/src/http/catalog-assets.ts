import type { Context, Hono } from "hono";
import { catalogAssetKey } from "../lib/catalog-asset-key";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

type StoredAsset = { object: R2Object | null; body: ReadableStream | null };

async function readAsset(
	bucket: R2Bucket,
	key: string,
	method: string,
): Promise<StoredAsset> {
	if (method === "HEAD") return { object: await bucket.head(key), body: null };
	const result = await bucket.get(key);
	return { object: result, body: result?.body ?? null };
}

/**
 * The colo's shared copy of public catalog assets. Cloudflare does not put a
 * Worker's own responses in the CDN cache, so without this every logo request
 * read R2 and a transient R2 failure became a 503. Cache availability must
 * never fail the read, so every cache error falls through to R2.
 */
function edgeCache(
	c: Context<{ Bindings: CloudflareEnv }>,
): { cache: Cache; waitUntil: (work: Promise<unknown>) => void } | undefined {
	if (typeof caches === "undefined" || !caches.default) return undefined;
	let waitUntil: (work: Promise<unknown>) => void;
	try {
		const ctx = c.executionCtx;
		waitUntil = (work) => ctx.waitUntil(work);
	} catch {
		return undefined;
	}
	return { cache: caches.default, waitUntil };
}

export function registerCatalogAssets(app: Hono<{ Bindings: CloudflareEnv }>) {
	// authz: public — only catalog assets, never the bucket's tenant prefixes.
	app.on(["GET", "HEAD"], "/catalog-assets/*", async (c) => {
		const key = catalogAssetKey(new URL(c.req.url).pathname);
		if (!key) return c.text("Not found", 404);
		if (!c.env.API_RATE_LIMITER) return c.text("Unavailable", 503);
		try {
			const limit = await c.env.API_RATE_LIMITER.limit({
				key: `catalog-assets:${c.req.header("CF-Connecting-IP") ?? "unknown"}`,
			});
			if (!limit.success) return c.text("Too many requests", 429);
		} catch (error) {
			// Fail open like the shared limiter's skipOnError: these are public,
			// cacheable catalog files, so a limiter outage should not hide them.
			console.warn({
				component: "catalog-assets",
				event: "catalog_assets.rate_limit_failed",
				exception: safeExceptionTopology(error),
				outcome: "allowed",
			});
		}
		const edge = edgeCache(c);
		// The Cache API keys GET requests only; HEAD reads the GET entry. The
		// query string is not part of the asset, so it is not part of the key.
		const url = new URL(c.req.url);
		const cacheKey = new Request(url.origin + url.pathname);
		const hit = edge
			? await edge.cache.match(cacheKey).catch(() => undefined)
			: undefined;
		if (hit) return c.req.method === "HEAD" ? new Response(null, hit) : hit;
		let asset: StoredAsset;
		try {
			asset = await readAsset(c.env.R2_BUCKET, key, c.req.method);
		} catch {
			// R2 reads fail transiently; one retry absorbs most of them.
			try {
				asset = await readAsset(c.env.R2_BUCKET, key, c.req.method);
			} catch (error) {
				console.error({
					component: "catalog-assets",
					event: "catalog_assets.storage_read_failed",
					exception: safeExceptionTopology(error),
					method: c.req.method,
					attempts: 2,
					outcome: "unavailable",
				});
				return c.text("Unavailable", 503, { "Retry-After": "5" });
			}
		}
		const { object, body } = asset;
		if (!object) return c.text("Not found", 404);
		const headers = new Headers();
		object.writeHttpMetadata(headers);
		headers.set("ETag", object.httpEtag);
		headers.set("Cache-Control", "public, max-age=3600");
		headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
		headers.set("X-Content-Type-Options", "nosniff");
		headers.set("Cross-Origin-Resource-Policy", "cross-origin");
		const response = new Response(body, { headers });
		if (edge && c.req.method === "GET")
			edge.waitUntil(
				edge.cache.put(cacheKey, response.clone()).catch(() => undefined),
			);
		return response;
	});
}
