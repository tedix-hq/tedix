import type { Hono } from "hono";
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
		return new Response(body, { headers });
	});
}
