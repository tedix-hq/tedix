import type { Env } from "./env";
import type { PageCacheRevisions } from "./native-page-cache";
import type { TenantBundle } from "@tedix/db/schema/tenant-bundles";
import type { OrgInfo } from "./cms-org-info";
import { isSoftNotFound } from "./public-proxy";
import { effectiveRequestHost } from "./public-proxy-hosts";
import { getCmsSiteBySlug } from "@tedix/db/queries/cms-sites/records";
import { getCmsRestoreEpoch } from "@tedix/db/queries/cms-restore-fences/fences";
import { cmsQueryDb } from "./core-store";
import {
	cmsRestoreFenceResponse,
	cmsTemporarilyUnavailableResponse,
} from "./tenant-restore-fence";
import { CmsRestoreFenceUnavailableError } from "./tenant-restore-permit-queries";
import {
	anonymousPageRequest,
	cachedTenantPage,
	pageCacheEligible,
	pageCacheKey,
} from "./tenant-page-cache";
import {
	diagnoseCmsProductSession,
	diagnoseCmsTenantRejection,
} from "./session-broker-diagnostics";
import { type ParentSpans, span } from "./tenant-timing";
import { finishTenantResponse } from "./cms-site-response";
import { prepareTenantRequest } from "./cms-tenant-routing";
import { tenantPageCache, type WarmMarketingPage } from "./cms-warm-pages";

export async function dispatchTenantRequest(options: {
	request: Request;
	env: Env;
	ctx: ExecutionContext;
	url: URL;
	tenantUrl: URL;
	org: OrgInfo;
	slug: string;
	bundle: TenantBundle;
	accountId: string;
	r2Token: string;
	normalizedPublicRequest: Request;
	normalizedRequest: Request;
	spans: ParentSpans;
	preDispatchStarted: number;
	knownRestoreEpoch?: number;
	knownPageCacheConfig?: PageCacheRevisions;
	onPage?: (page: WarmMarketingPage) => void;
}): Promise<Response> {
	const {
		request,
		env,
		ctx,
		url,
		tenantUrl,
		org,
		slug,
		bundle,
		accountId,
		r2Token,
		normalizedPublicRequest,
		normalizedRequest,
		spans,
		preDispatchStarted,
		knownRestoreEpoch,
		knownPageCacheConfig,
		onPage,
	} = options;
	try {
		const site =
			knownPageCacheConfig === undefined
				? await getCmsSiteBySlug(cmsQueryDb(env), slug)
				: null;
		const pageCacheConfig = knownPageCacheConfig ?? site?.config ?? {};
		const pageRevision = pageCacheConfig.pageCacheRevision ?? "0";
		const restoreEpoch =
			knownRestoreEpoch ??
			(await getCmsRestoreEpoch(cmsQueryDb(env), {
				siteId: org.siteId,
				slug,
			}));
		if (restoreEpoch === null) return cmsRestoreFenceResponse();
		const publicPageEligible = pageCacheEligible(request, tenantUrl.pathname);
		let prepared: Awaited<ReturnType<typeof prepareTenantRequest>> | undefined;
		// Cache hits can skip the loader and request preparation entirely.
		const renderTenant = async (
			select: (protectedRequest: Request) => Request = (r) => r,
		): Promise<Response> => {
			prepared ??= await prepareTenantRequest({
				request,
				normalizedPublicRequest,
				normalizedRequest,
				env,
				ctx,
				org,
				slug,
				bundle,
				accountId,
				r2Token,
				restoreEpoch,
				pageRevision: publicPageEligible ? pageRevision : undefined,
				spans,
			});
			if (prepared.response) return prepared.response;
			return prepared.fetchTenant(select(prepared.tenantRequest));
		};

		let loaderResponse: Response;
		let pageKey: Request | null = null;
		const queryTemplate =
			slug === env.MARKETING_SITE_SLUG ? org.templateSlug : undefined;
		try {
			spans["tenant.preDispatch"] = Date.now() - preDispatchStarted;
			pageKey = publicPageEligible
				? await pageCacheKey(
						request,
						tenantUrl,
						{
							siteId: org.siteId,
							slug,
							restoreEpoch,
							bundleEtag: bundle.etag,
							bundleVersion: bundle.version,
							contentRevision: pageCacheConfig.pageCacheSharedRevision ?? "0",
						},
						queryTemplate,
					)
				: null;
			loaderResponse = await span(spans, "loader.fetch", () =>
				pageKey
					? cachedTenantPage({
							cache: tenantPageCache(),
							key: pageKey,
							templateSlug: org.templateSlug,
							pathname: tenantUrl.pathname,
							revisions: pageCacheConfig,
							waitUntil: (promise) => ctx.waitUntil(promise),
							render: () =>
								renderTenant((r) => anonymousPageRequest(r, queryTemplate)),
						})
					: renderTenant(),
			);
			if (!publicPageEligible) {
				loaderResponse = new Response(loaderResponse.body, loaderResponse);
				loaderResponse.headers.set("X-Tedix-Page-Cache", "BYPASS");
				loaderResponse.headers.set(
					"X-Tedix-Page-Cache-Reason",
					"request-not-eligible",
				);
			}
			if (
				isSoftNotFound(
					loaderResponse,
					prepared?.tenantRequest ?? normalizedRequest,
				)
			) {
				loaderResponse = await span(spans, "loader.notFoundFetch", () =>
					renderTenant(
						(protectedRequest) =>
							new Request(
								new URL("/404", protectedRequest.url),
								protectedRequest,
							),
					),
				);
			}
		} catch (loaderErr) {
			if (loaderErr instanceof CmsRestoreFenceUnavailableError) {
				// The site's permit coordinator failed for a moment; a closed fence
				// is refused before this point. The visitor can retry.
				console.error(`[cms-runtime] restore permit unavailable for ${slug}`);
				return cmsTemporarilyUnavailableResponse();
			}
			const loaderMsg =
				loaderErr instanceof Error ? loaderErr.message : String(loaderErr);
			// @astrojs/cloudflare calls env.ASSETS.fetch() for unmatched static paths.
			// Worker Loader doesn't support a real ASSETS binding so we omit it;
			// the resulting TypeError means "no such static file" → 404.
			if (
				loaderMsg.includes("ASSETS") ||
				loaderMsg.includes("reading 'fetch'")
			) {
				return new Response("Not Found", { status: 404 });
			}
			console.error(`[cms-runtime] loader fetch threw for ${slug}:`, loaderErr);
			return new Response(`Loader error: ${loaderMsg}`, { status: 502 });
		}

		const tenantRequest = prepared?.tenantRequest ?? normalizedRequest;
		const brokerDiagnostic = diagnoseCmsProductSession(request, {
			projectId: env.DESCOPE_PROJECT_ID,
			tenantId: org.descopeTenantId,
		});
		// authz: public — not a route: diagnostic log after the tenant runtime already enforced admin auth.
		if (
			brokerDiagnostic &&
			url.pathname.startsWith("/_emdash/admin") &&
			(loaderResponse.status === 401 ||
				(loaderResponse.status >= 300 && loaderResponse.status < 400))
		) {
			console.warn(
				JSON.stringify({
					event: "cms.session_broker_tenant_rejected",
					status: loaderResponse.status,
					...brokerDiagnostic,
					...diagnoseCmsTenantRejection(tenantRequest, loaderResponse),
				}),
			);
		}

		const requestHost = effectiveRequestHost(tenantRequest, tenantUrl.host);
		const response = await finishTenantResponse(
			loaderResponse,
			request,
			env,
			org,
			tenantUrl,
			requestHost,
			spans,
			restoreEpoch,
		);
		if (
			onPage &&
			pageKey &&
			response.status === 200 &&
			response.headers.get("Content-Type")?.startsWith("text/html") &&
			["HIT", "MISS", "STALE"].includes(
				response.headers.get("X-Tedix-Page-Cache") ?? "",
			)
		) {
			onPage({
				key: pageKey.url,
				tenantUrl: tenantUrl.href,
				requestHost,
				org,
				identity: { siteId: org.siteId, slug, restoreEpoch },
				revisions: pageCacheConfig,
			});
		}
		return response;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.error(`[cms-runtime] ${slug} ${url.pathname}:`, msg);
		return new Response("Internal Server Error", { status: 500 });
	}
}
