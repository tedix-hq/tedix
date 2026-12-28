import { isRecord } from "@tedix/api-contract/utils/is-record";
import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import {
	withSecurityHeaders,
	isDocumentNavigation,
	isOrpcTransportPath,
	refuseApi,
} from "./os-worker-responses";
import type { OsRouterEnv } from "./worker";

export interface TenantResolution {
	provisioned: boolean;
	organizationId?: string | null;
	identityProvider?: "oidc";
	/**
	 * The host org's Descope tenant id. The proxy asserts it as
	 * `X-Tedix-Tenant-Id` on every forwarded request so the HOSTNAME decides
	 * the organization context — never whichever tenant the caller's session
	 * happens to have selected. apps/api independently proves the caller's
	 * membership in the asserted tenant and fails closed on a mismatch.
	 */
	descopeTenantId?: string | null;
}

export type TenantResolver = (
	env: OsRouterEnv,
	slug: string,
) => Promise<TenantResolution>;

/** Provisioned answers are stable; unprovisioned slugs re-check sooner so a fresh activation propagates fast. */
const PROVISIONED_TTL_SECONDS = 300;
const UNPROVISIONED_TTL_SECONDS = 60;

export const resolveTenantViaApi: TenantResolver = async (env, slug) => {
	if (!env.API_SERVICE) {
		throw new Error("API_SERVICE binding is absent");
	}
	const result = await callRpc<TenantResolution>(
		"osTenant/resolve",
		{ slug },
		{
			apiUrl: "https://api",
			fetch: serviceBindingFetch(env.API_SERVICE),
			headers: { "X-Service-Binding": "true" },
			timeoutMs: 5_000,
			// Read-only resolution; one retry covers a transient binding hiccup.
			retry: 1,
		},
	);
	return {
		provisioned: result.provisioned === true,
		organizationId: result.organizationId ?? null,
		...(result.identityProvider
			? { identityProvider: result.identityProvider }
			: {}),
		descopeTenantId: result.descopeTenantId ?? null,
	};
};

/** A cached answer of any other shape is ignored and the API is asked again. */
function isTenantResolution(value: unknown): value is TenantResolution {
	const text = (field: unknown) => field == null || typeof field === "string";
	return (
		isRecord(value) &&
		typeof value.provisioned === "boolean" &&
		text(value.organizationId) &&
		text(value.descopeTenantId) &&
		(value.identityProvider === undefined || value.identityProvider === "oidc")
	);
}

function resolutionCache(): Cache | undefined {
	return (globalThis as { caches?: { default?: Cache } }).caches?.default;
}

function resolutionCacheKey(slug: string): Request {
	return new Request(`https://tenant-resolve.tedix-os.internal/${slug}`);
}

export async function resolveWithCache(
	env: OsRouterEnv,
	slug: string,
	resolver: TenantResolver,
): Promise<TenantResolution | "unavailable"> {
	const cache = resolutionCache();
	const key = resolutionCacheKey(slug);
	if (cache) {
		try {
			const hit = await cache.match(key);
			const cached: unknown = await hit?.json();
			if (isTenantResolution(cached)) return cached;
		} catch {
			console.error(
				"OS tenant resolution cache read failed; checking the API.",
			);
		}
	}
	try {
		const resolution = await resolver(env, slug);
		if (cache) {
			const ttl = resolution.provisioned
				? PROVISIONED_TTL_SECONDS
				: UNPROVISIONED_TTL_SECONDS;
			try {
				await cache.put(
					key,
					new Response(JSON.stringify(resolution), {
						headers: {
							"Content-Type": "application/json",
							"Cache-Control": `max-age=${ttl}`,
						},
					}),
				);
			} catch {
				console.error("OS tenant resolution cache write failed.");
			}
		}
		return resolution;
	} catch (error) {
		console.error(
			`OS tenant resolution failed for slug "${slug}": ${(error as Error).message}`,
		);
		return "unavailable";
	}
}

/** A routing outage stays closed, but documents can recover without a blank shell. */
export function tenantResolutionUnavailable(request: Request): Response {
	const requestId = crypto.randomUUID();
	const url = new URL(request.url);
	console.error("OS tenant resolution unavailable", {
		requestId,
		hostname: url.hostname,
	});
	const reason = `Tenant resolution is temporarily unavailable. Reference: ${requestId}`;
	const document =
		isDocumentNavigation(request) && !isOrpcTransportPath(url.pathname);
	const response = document
		? withSecurityHeaders(
				new Response(
					request.method === "HEAD"
						? null
						: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Organization temporarily unavailable</title>
<style>body{font:1rem/1.5 system-ui,sans-serif;margin:0;padding:24px;min-height:80vh;display:grid;place-items:center;background:#fafafa;color:#202020}main{max-width:36rem}h1{font-size:1.5rem}a{display:inline-block;padding:12px 20px;border:1px solid currentColor;border-radius:8px;color:inherit}small{display:block;margin-top:24px;overflow-wrap:anywhere}@media(prefers-color-scheme:dark){body{background:#181818;color:#eee}}</style>
</head><body><main><h1>Organization temporarily unavailable</h1>
<p>We couldn’t load this organization. Please wait a moment, then try again.</p>
<a href="">Try again</a><small>Reference: ${requestId}</small></main></body></html>`,
					{
						status: 503,
						headers: {
							"Content-Type": "text/html; charset=utf-8",
							"Content-Security-Policy":
								"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
						},
					},
				),
			)
		: refuseApi(url, 503, "SERVICE_UNAVAILABLE", reason);
	response.headers.set("Retry-After", "5");
	response.headers.set("X-Request-Id", requestId);
	return response;
}
