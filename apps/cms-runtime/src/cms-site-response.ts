import type { Env } from "./env";
import type { OrgInfo } from "./cms-org-info";
import { applyEdgeResponseHeaders } from "./public-proxy";
import {
	dropRetiredHotThemeLink,
	patchReverseProxyHtml,
} from "./public-proxy-html";
import {
	patchReverseProxyLocation,
	withLeadAttribution,
} from "./public-proxy-response-rewrite";
import {
	canonicalizeSitemapUrls,
	sitemapUsesTrailingSlash,
} from "./public-proxy-sitemap";
import {
	applyContentSignal,
	applyEdgeCacheHeaders,
} from "./edge-cache-headers";
import { withCmsAgentDiscoveryLinks } from "./agent-discovery";
import { ensureWebMcpBridge } from "./webmcp-bridge";
import {
	pageCacheEligible,
	usesPublicPageQueryAllowlist,
} from "./tenant-page-cache";
import { type ParentSpans, parentServerTiming, span } from "./tenant-timing";
import { serializeException } from "@tedix/worker-kit/logger";

export async function finishTenantResponse(
	loaderResponse: Response,
	request: Request,
	env: Env,
	org: OrgInfo,
	tenantUrl: URL,
	requestHost: string,
	spans: ParentSpans,
	restoreEpoch: number,
): Promise<Response> {
	// Buffer the response body from the Worker Loader boundary.
	// The LOADER binding returns responses as ReadableStream regardless of
	// how the inner worker serialised them (even ArrayBuffer). HTML, JSON,
	// and error responses all need to be drained here — the "content-length
	// set, unaffected" assumption was wrong: the boundary re-streams
	// everything, so JSON API error bodies arrive as empty streams without
	// this buffering step.
	let response = loaderResponse;
	const ct = loaderResponse.headers.get("content-type") ?? "";
	const shouldBuffer =
		loaderResponse.body &&
		(ct.startsWith("text/html") ||
			ct.startsWith("application/xml") ||
			ct.startsWith("text/xml") ||
			ct.startsWith("application/json") ||
			loaderResponse.status >= 400);
	if (shouldBuffer) {
		try {
			const headers = new Headers(loaderResponse.headers);
			const body = await span(spans, "loader.buffer", () =>
				loaderResponse.arrayBuffer(),
			);
			const shouldPatchReverseProxyText =
				ct.startsWith("text/html") ||
				ct.startsWith("application/xml") ||
				ct.startsWith("text/xml") ||
				ct.startsWith("text/plain");
			// `Uint8Array<ArrayBuffer>`, not bare `Uint8Array`: Emdash 0.34's
			// `db/do-sql` types side-effect import `emdash`, whose type chain
			// references `astro/client` and so pulls `lib.dom` into this
			// Worker's program. DOM's `BufferSource` accepts only an
			// `ArrayBuffer`-backed view, so the default `ArrayBufferLike`
			// type argument no longer satisfies `BodyInit`.
			let responseBody: ArrayBuffer | Uint8Array<ArrayBuffer> = body;
			if (shouldPatchReverseProxyText) {
				const decodedBody = new TextDecoder().decode(body);
				const textBody = ct.startsWith("text/html")
					? ensureWebMcpBridge(dropRetiredHotThemeLink(decodedBody), org)
					: canonicalizeSitemapUrls(
							decodedBody,
							sitemapUsesTrailingSlash(org, env),
							loaderResponse.headers.get("X-EmDash-Sitemap-Canonical") === "1",
						);
				const patched = patchReverseProxyHtml(textBody, org);
				responseBody =
					ct.startsWith("text/html") &&
					org.slug === env.MARKETING_SITE_SLUG &&
					usesPublicPageQueryAllowlist(org.templateSlug) &&
					pageCacheEligible(request, tenantUrl.pathname)
						? await withLeadAttribution(
								patched,
								new URL(request.url),
								tenantUrl.pathname,
							)
						: new TextEncoder().encode(patched);
			}
			headers.set("content-length", String(responseBody.byteLength));
			headers.delete("transfer-encoding");
			response = new Response(responseBody, {
				status: loaderResponse.status,
				statusText: loaderResponse.statusText,
				headers,
			});
		} catch (bufErr) {
			console.error(
				`[cms-runtime] html buffer failed for ${org.slug}:`,
				serializeException(bufErr),
			);
			response = new Response(
				`Buffer error: ${bufErr instanceof Error ? bufErr.message : String(bufErr)}`,
				{ status: 502 },
			);
		}
	}
	const location = patchReverseProxyLocation(
		response.headers.get("location"),
		org,
	);
	if (location && location !== response.headers.get("location")) {
		const headers = new Headers(response.headers);
		headers.set("location", location);
		response = new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	}
	response = applyEdgeResponseHeaders(
		response,
		requestHost,
		org,
		tenantUrl.pathname,
	);
	response = applyContentSignal(response);
	response = applyEdgeCacheHeaders(
		response,
		request.method,
		tenantUrl.pathname,
		pageCacheEligible(request, tenantUrl.pathname) &&
			["HIT", "MISS", "STALE"].includes(
				response.headers.get("X-Tedix-Page-Cache") ?? "",
			),
	);

	// Emit the parent-side spans. Without this the tenant isolate's own
	// Server-Timing is all you see, and a parent-side regression (a cold
	// bundle read costing 15s) is invisible — which is exactly how the
	// packed-bundle path was dropped and went unnoticed in production.
	const parentTiming = parentServerTiming(spans);
	if (parentTiming) {
		const timed = new Headers(response.headers);
		timed.append("Server-Timing", parentTiming);
		response = new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers: timed,
		});
	}

	return withCmsAgentDiscoveryLinks(response, org);
}
