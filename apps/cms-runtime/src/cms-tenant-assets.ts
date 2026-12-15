import type { Env } from "./env";
import type { OrgInfo } from "./public-proxy";
import { parseTransformParams } from "emdash/media/image-endpoint";
import { isCmsDeployProbe } from "./deploy-probe";
import { staticAssetResponse } from "./static-assets";
import {
	publicAssetCacheEligible,
	publicAssetCacheRequest,
	publicAssetClientResponse,
} from "./tenant-public-cache";
import {
	IMAGE_ENDPOINT_ROUTE,
	imageTransformResponse,
	tenantMediaKeyFromHref,
} from "./tenant-media";
import type { TenantCachedAssetProps } from "./tenant-storage";

/**
 * Serves tenant static assets and native image transforms from the parent
 * Worker, before Worker Loader dispatch. Returns null when the request needs
 * the tenant isolate.
 */
export async function cmsTenantAssetResponse(options: {
	request: Request;
	env: Env;
	ctx: ExecutionContext;
	org: OrgInfo;
	slug: string;
	url: URL;
	tenantUrl: URL;
	accountId: string;
	r2Token: string;
	knownRestoreEpoch?: number;
}): Promise<Response | null> {
	const {
		request,
		env,
		ctx,
		org,
		slug,
		url,
		tenantUrl,
		accountId,
		r2Token,
		knownRestoreEpoch,
	} = options;
	// ── Static assets (/_astro/*) ─────────────────────────────────────────
	// Astro's SSR bundle can't serve static assets on its own — it needs an
	// ASSETS binding that Worker Loader doesn't supply. We store content-hashed
	// assets (fonts, CSS chunks, JS) in TENANT_BUNDLES under
	// static/{slug}/{filename} during deploy and serve them here before the
	// Worker Loader is ever invoked. Cache-Control is immutable because Astro
	// content-hashes every filename.
	// authz: public — public content-hashed Astro static assets for the tenant site.
	if (
		knownRestoreEpoch !== undefined &&
		publicAssetCacheEligible(request) &&
		(tenantUrl.pathname.startsWith("/_astro/") ||
			tenantUrl.pathname === IMAGE_ENDPOINT_ROUTE)
	) {
		const props: TenantCachedAssetProps = {
			siteId: org.siteId,
			slug,
			restoreEpoch: knownRestoreEpoch,
			hostname: url.hostname,
			r2BucketName: org.r2BucketName,
			publicPathPrefix: org.publicPathPrefix,
		};
		try {
			const factories = ctx.exports as unknown as {
				TenantCachedAssets(options: { props: TenantCachedAssetProps }): Fetcher;
				TenantR2(options: {
					props: {
						bucketName: string;
						accountId: string;
						token: string;
						siteId: string;
						slug: string;
						restoreEpoch: number;
					};
				}): { head(key: string): Promise<{ httpEtag: string } | null> };
			};
			if (tenantUrl.pathname === IMAGE_ENDPOINT_ROUTE) {
				const key = tenantMediaKeyFromHref(
					tenantUrl.searchParams.get("href"),
					org.publicPathPrefix,
				);
				if (key && parseTransformParams(tenantUrl.searchParams).ok) {
					const metadata = await factories
						.TenantR2({
							props: {
								bucketName: org.r2BucketName,
								accountId,
								token: r2Token,
								siteId: org.siteId,
								slug,
								restoreEpoch: knownRestoreEpoch,
							},
						})
						.head(key);
					if (metadata?.httpEtag) props.sourceEtag = metadata.httpEtag;
				}
			}
			if (tenantUrl.pathname.startsWith("/_astro/") || props.sourceEtag) {
				const cached = await factories
					.TenantCachedAssets({ props })
					.fetch(publicAssetCacheRequest(tenantUrl));
				if (cached.status === 200)
					return publicAssetClientResponse(
						request,
						cached,
						Boolean(props.sourceEtag),
					);
				await cached.body?.cancel();
			}
		} catch (error) {
			console.error(
				"[cms-runtime] asset cache failed; serving uncached",
				error,
			);
		}
	}
	const staticAsset = await staticAssetResponse(
		request,
		env.TENANT_BUNDLES,
		slug,
		tenantUrl.pathname,
	);
	if (staticAsset) return staticAsset;

	// ── Image transforms (/_image) ────────────────────────────────────────
	// See imageTransformResponse() above: the real Cloudflare Images binding
	// can't be forwarded into the dispatched isolate, so transforms are
	// served directly from this parent Worker. Any non-match (wrong route,
	// non-EmDash media, non-raster source, or an error) falls through to
	// Worker Loader dispatch unchanged.
	const imageTransform = await imageTransformResponse(
		env,
		org,
		accountId,
		r2Token,
		tenantUrl,
	);
	if (imageTransform) return imageTransform;
	if (isCmsDeployProbe(request) && tenantUrl.pathname === IMAGE_ENDPOINT_ROUTE)
		return new Response("Native image transform unavailable", { status: 502 });
	return null;
}
