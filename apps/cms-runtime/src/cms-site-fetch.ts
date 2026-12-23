import type { Env } from "./env";
import {
	getCmsSiteByActiveWwwAlias,
	getCmsSiteBySlug,
} from "@tedix/db/queries/cms-sites/records";
import type { PageCacheRevisions } from "./native-page-cache";
import type { TenantBundle } from "@tedix/db/schema/tenant-bundles";
import { cmsRuntimePlatformHosts } from "./platform-hosts";
import { marketingResponse } from "./marketing";
import { isMarketingContactPath } from "./marketing-contact";
import {
	isMarketingHost,
	redirectLegacyMarketingBlog,
} from "./marketing-legacy-routing";
import {
	wwwCompanionRedirect,
	resolveSlug,
	isWwwCompanionPublicPath,
} from "./public-proxy-hosts";
import { lookupOrg } from "./cms-org-info";
import { normalizePublicProxyRequest } from "./public-proxy";
import {
	DATABASE_RECOVERY_BOOKMARK_ADMIN_PATH,
	DATABASE_RUNTIME_ADMIN_PATH,
	DATABASE_CONTENT_ROWS_ADMIN_PATH,
	DATABASE_DEPROVISION_ADMIN_PATH,
	DATABASE_RECOVER_ADMIN_PATH,
	DATABASE_STORAGE_ADMIN_PATH,
	CMS_RECOVERY_ADMIN_PATH,
	CMS_SITE_RESTORE_ADMIN_PATH,
	DATABASE_SCHEMA_DIAGNOSTIC_PATH,
	MEDIA_BUCKET_ADMIN_PATH,
} from "./internal-admin-http";
import { lookupActiveBundle } from "./tenant-bundles";
import { type ParentSpans, span } from "./tenant-timing";
import { hasAttestedCmsHumanIdentity } from "./tenant-human-auth";
import {
	handleCmsSessionBroker,
	withCmsProductSession,
} from "./session-broker";
import { databaseRuntimeAdminResponse } from "./database-runtime-admin";
import { isWebMcpRequestPath } from "./webmcp-bridge";
import { handleWebMcpRequest } from "./webmcp-request";
import { isCmsDeployProbe, serveCmsDeployProbe } from "./deploy-probe";
import { cmsQueryDb, freshCmsQueryDb } from "./core-store";
import {
	cmsRestoreFenceResponse,
	cmsTemporarilyUnavailableResponse,
	withCmsRestoreResponsePermit,
	withSharedCmsRestorePermit,
} from "./tenant-restore-fence";
import { leasedCmsRestorePermitQueries } from "./tenant-restore-permit-queries";
import { pageCacheEligible, publicPageRequestKey } from "./tenant-page-cache";
import {
	publicRestorePermitQueries,
	publicRestorePermitEligible,
} from "./public-restore-permits";
import { PUBLISHED_FALLBACK_ADMIN_PATH } from "./published-fallback";
import { THEME_PREVIEW_PATH } from "@tedix/provisioning/cms-theme-candidate";
import { serveThemePreview } from "./theme-preview-response";
import { themePreviewEntrypoint } from "./theme-preview-entrypoint";
import { sweepCmsRestorePermitLeases } from "./cms-restore-permit-leases";
import {
	POPPY_DISCOVERY_PATH,
	loadPoppyDiscovery,
	poppyDiscoveryResponse,
} from "./poppy-discovery";
import { cmsOriginRedirectResponse } from "./cms-origin-redirect";
import { cmsServiceAdminResponse } from "./cms-site-admin-routes";
import { cmsTenantAssetResponse } from "./cms-tenant-assets";
import { dispatchTenantRequest } from "./cms-tenant-dispatch";
import {
	MARKETING_ROUTE_TTL_MS,
	rememberWarmMarketingPage,
	serveWarmMarketingPage,
	type WarmMarketingPage,
} from "./cms-warm-pages";
import {
	PUBLIC_SERVE_ATTEMPTS,
	PUBLIC_SERVE_RETRY_DELAYS_MS,
	describePublicServeError,
	isCmsDatabaseUnavailable,
	openPublishedFallback,
	publishedFallbackAdminResponse,
} from "./cms-public-serve";

// ── Main fetch handler ────────────────────────────────────────────

async function fetchCmsSite(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	knownHost?: { slug: string; customDomain: boolean } | null,
	knownAlias?: Awaited<ReturnType<typeof getCmsSiteByActiveWwwAlias>>,
	knownRestoreEpoch?: number,
	knownPageCacheConfig?: PageCacheRevisions,
	knownBundle?: TenantBundle | null,
	onPage?: (page: WarmMarketingPage) => void,
	webMcpOnly = false,
): Promise<Response> {
	const url = new URL(request.url);
	// authz: public — liveness + deployed-sha probe; serves no tenant data.
	if (
		(request.method === "GET" || request.method === "HEAD") &&
		url.hostname === cmsRuntimePlatformHosts(env).healthHostname &&
		url.pathname === "/health"
	) {
		return Response.json(
			{
				status: "ok",
				service: "cms-runtime",
				deployedSha: env.GIT_SHA,
			},
			{ headers: { "Cache-Control": "no-store" } },
		);
	}
	const marketing = await marketingResponse(request, env);
	if (marketing) return marketing;
	const companionRedirect = await wwwCompanionRedirect(
		request,
		url,
		env,
		knownAlias,
	);
	if (companionRedirect) return companionRedirect;
	const resolvedHost =
		knownHost === undefined ? await resolveSlug(env, url.hostname) : knownHost;
	if (!resolvedHost) {
		return new Response("Not Found — invalid CMS hostname", { status: 404 });
	}
	const { slug } = resolvedHost;

	const accountId = env.CF_ACCOUNT_ID;
	const r2Token = env.CLOUDFLARE_R2_API_TOKEN;
	if (!accountId || !r2Token) {
		return new Response(
			"cms-runtime misconfigured: missing CF_ACCOUNT_ID or CLOUDFLARE_R2_API_TOKEN",
			{ status: 503 },
		);
	}
	const serviceAdmin = await cmsServiceAdminResponse({
		env,
		request,
		slug,
		url,
		accountId,
		r2Token,
	});
	if (serviceAdmin) return serviceAdmin;
	const spans: ParentSpans = {};
	const preDispatchStarted = Date.now();
	const org = await span(spans, "tenant.lookupOrg", () =>
		lookupOrg(
			env,
			slug,
			resolvedHost.customDomain ||
				hasAttestedCmsHumanIdentity(request, env.CMS_INTERNAL_AUTH_TOKEN),
		),
	);
	if (!org) {
		return new Response(`Not Found — no CMS for "${slug}"`, { status: 404 });
	}

	const brokerResponse = await handleCmsSessionBroker(
		request,
		env,
		org.descopeTenantId,
		slug,
	);
	if (brokerResponse) return brokerResponse;

	const databaseRuntimeAdmin = await databaseRuntimeAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (databaseRuntimeAdmin) return databaseRuntimeAdmin;

	const originRedirect = cmsOriginRedirectResponse(request, url, env, org);
	if (originRedirect) return originRedirect;

	// Reverse-proxy-normalized, but not yet safe to hand to the isolate: the
	// Studio internal-auth header is still the raw shared secret at this
	// point. `tenantRequest` below is the authenticated, re-scoped copy.
	const { request: normalizedPublicRequest, url: tenantUrl } =
		normalizePublicProxyRequest(request, url, org);
	const normalizedRequest = withCmsProductSession(
		normalizedPublicRequest,
		env.CMS_INTERNAL_AUTH_TOKEN,
	);

	// ── WebMCP bridge + JSON-RPC endpoint (/_tedix/webmcp/*) ──────────────
	// Served at the parent level. Tenants get the read-only default packs unless metadata policy disables
	// the surface or narrows its pack list.
	// Public proxy normalization transfers the original body stream; read its
	// normalized copy so JSON-RPC POSTs remain parseable on custom domains.
	const webMcp = await handleWebMcpRequest(
		normalizedRequest,
		org,
		tenantUrl.pathname,
		env.WEBMCP_RATE_LIMITER,
	);
	if (webMcp) return webMcp;
	// Dispatched without a restore permit, so it must never reach tenant code.
	if (webMcpOnly) return new Response("Not Found", { status: 404 });

	const assetResponse = await cmsTenantAssetResponse({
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
	});
	if (assetResponse) return assetResponse;

	const bundle =
		knownBundle === undefined
			? await span(spans, "tenant.lookupBundle", () =>
					lookupActiveBundle(env, slug),
				)
			: knownBundle;
	if (!bundle) {
		return new Response(`502 — no active bundle for "${slug}"`, {
			status: 502,
		});
	}

	return dispatchTenantRequest({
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
	});
}

export async function handleCmsRequest(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
): Promise<Response> {
	const url = new URL(request.url);
	if (url.pathname === PUBLISHED_FALLBACK_ADMIN_PATH)
		return publishedFallbackAdminResponse(request, env);
	if (url.pathname.startsWith(THEME_PREVIEW_PATH))
		return serveThemePreview(request, env, (candidate, org, tenantRequest) =>
			themePreviewEntrypoint(env, ctx, candidate, org).fetch(tenantRequest),
		);
	const { healthHostname, marketingBlogHostname } =
		cmsRuntimePlatformHosts(env);
	if (url.hostname === marketingBlogHostname)
		return redirectLegacyMarketingBlog(request, url);
	const marketingSlug = isMarketingHost(url.hostname, env)
		? env.MARKETING_SITE_SLUG
		: undefined;
	const routeKey =
		marketingSlug && pageCacheEligible(request, url.pathname)
			? JSON.stringify([marketingSlug, publicPageRequestKey(request, "tedix")])
			: undefined;
	if (routeKey) {
		try {
			const hit = await serveWarmMarketingPage(request, env, ctx, routeKey);
			if (hit) return hit;
		} catch (error) {
			console.warn(
				"[cms-runtime] warm page admission failed",
				describePublicServeError(error),
			);
		}
	}
	try {
		await sweepCmsRestorePermitLeases(cmsQueryDb(env));
	} catch (error) {
		console.error("[cms-runtime] restore lease sweep failed:", error);
	}

	// Health is installation-scoped. Service-only routes must remain reachable
	// while the public site is closed for a restore; each handler checks auth.
	if (
		(url.hostname === healthHostname && url.pathname === "/health") ||
		[
			DATABASE_RUNTIME_ADMIN_PATH,
			DATABASE_CONTENT_ROWS_ADMIN_PATH,
			DATABASE_DEPROVISION_ADMIN_PATH,
			DATABASE_RECOVER_ADMIN_PATH,
			DATABASE_STORAGE_ADMIN_PATH,
			DATABASE_RECOVERY_BOOKMARK_ADMIN_PATH,
			CMS_RECOVERY_ADMIN_PATH,
			CMS_SITE_RESTORE_ADMIN_PATH,
			DATABASE_SCHEMA_DIAGNOSTIC_PATH,
			MEDIA_BUCKET_ADMIN_PATH,
		].includes(url.pathname)
	)
		return fetchCmsSite(request, env, ctx);
	if (url.hostname === env.CLI_DOWNLOAD_HOST)
		return fetchCmsSite(request, env, ctx);
	if (!env.MARKETING_SITE_SLUG && isMarketingHost(url.hostname, env))
		return cmsRestoreFenceResponse();

	// D1 routing and admission can be retried until the request is dispatched.
	let dispatched = false;
	const fallback = await openPublishedFallback(request, env, ctx);
	const serve = async (): Promise<Response> => {
		const expiresAt = Date.now() + MARKETING_ROUTE_TTL_MS;
		const db = cmsQueryDb(env);
		const isPublicAlias =
			(request.method === "GET" || request.method === "HEAD") &&
			isWwwCompanionPublicPath(url.pathname);
		const alias = isPublicAlias
			? await getCmsSiteByActiveWwwAlias(db, url.hostname)
			: null;
		const resolved = alias
			? null
			: marketingSlug
				? { slug: marketingSlug, customDomain: false }
				: await resolveSlug(env, url.hostname);
		const slug = alias?.slug ?? marketingSlug ?? resolved?.slug;
		if (!slug) {
			dispatched = true;
			return fetchCmsSite(request, env, ctx, resolved, alias);
		}
		// Both reads stay fresh. Overlap platform metadata I/O before admission;
		// tenant content and cache bodies still require the restore permit.
		const [site, bundle] = await Promise.all([
			alias ?? getCmsSiteBySlug(db, slug),
			pageCacheEligible(request, url.pathname) || isCmsDeployProbe(request)
				? lookupActiveBundle(env, slug)
				: undefined,
		]);
		if (!site) {
			// Only an unclaimed platform subdomain is provably absent; the
			// marketing site and custom domains keep failing closed.
			if (!marketingSlug && resolved && !resolved.customDomain)
				return new Response("CMS site not found", {
					status: 404,
					headers: { "Cache-Control": "no-store" },
				});
			return cmsRestoreFenceResponse();
		}
		// authz: public — only the owning organization's published Poppy fields,
		// and only when its Poppy domain is this host; otherwise the site serves.
		if (
			url.pathname === POPPY_DISCOVERY_PATH &&
			(request.method === "GET" || request.method === "HEAD") &&
			site.organizationId
		) {
			// A failed lookup falls back to the site's own files, never to a 5xx.
			const document = await loadPoppyDiscovery(
				env,
				site.organizationId,
				url.hostname,
			).catch(() => null);
			if (document) {
				dispatched = true;
				return poppyDiscoveryResponse(request, document);
			}
		}
		// WebMCP answers from platform metadata and reads pages through the
		// public site, whose own requests hold restore permits. Holding one
		// here only added ledger writes whose failures broke the response.
		if (isWebMcpRequestPath(url.pathname)) {
			dispatched = true;
			return fetchCmsSite(
				request,
				env,
				ctx,
				resolved,
				alias,
				site.restoreEpoch,
				site.config ?? {},
				bundle,
				undefined,
				true,
			);
		}
		const identity = {
			siteId: site.id,
			slug: site.slug,
			restoreEpoch: site.restoreEpoch,
		};
		const run = () =>
			fetchCmsSite(
				request,
				env,
				ctx,
				resolved,
				alias,
				site.restoreEpoch,
				site.config ?? {},
				bundle,
				routeKey && !alias
					? (page) =>
							rememberWarmMarketingPage(
								routeKey,
								page,
								identity.siteId,
								expiresAt,
							)
					: undefined,
			);
		const withDb = freshCmsQueryDb(env);
		const restoreQueries = publicRestorePermitEligible(request)
			? () =>
					publicRestorePermitQueries(
						withDb,
						(task) => ctx.waitUntil(task),
						false,
						(error) => ctx.abort(error),
					)
			: undefined;
		const permitted = await withCmsRestoreResponsePermit(
			db,
			identity,
			async () => {
				dispatched = true;
				if (request.method !== "POST" || !isMarketingContactPath(url.pathname))
					return isCmsDeployProbe(request)
						? serveCmsDeployProbe(
								request,
								bundle,
								() => lookupActiveBundle(env, slug),
								run,
							)
						: run();
				return withSharedCmsRestorePermit(env, identity, run);
			},
			leasedCmsRestorePermitQueries({
				withDb,
				waitUntil: (task) => ctx.waitUntil(task),
				abort: (error) => ctx.abort(error),
			}),
			withDb,
			restoreQueries?.(),
			restoreQueries,
		);
		return permitted.admitted ? permitted.value : cmsRestoreFenceResponse();
	};
	const replayable = request.method === "GET" || request.method === "HEAD";
	for (let attempt = 1; ; attempt++) {
		try {
			const response = await serve();
			if (
				response.status === 503 &&
				response.headers.get("X-Tedix-Cms-Unavailable") === "transient"
			) {
				const saved = await fallback.read();
				if (saved) {
					void response.body?.cancel();
					return saved;
				}
			}
			fallback.save(response);
			return response;
		} catch (error) {
			const detail = describePublicServeError(error);
			if (isCmsDatabaseUnavailable(error)) {
				const saved = await fallback.read();
				if (saved) return saved;
			}
			if (replayable && !dispatched && attempt < PUBLIC_SERVE_ATTEMPTS) {
				console.warn("[cms-runtime] public request failed; retrying", {
					attempt,
					detail,
				});
				await new Promise((resolve) =>
					setTimeout(resolve, PUBLIC_SERVE_RETRY_DELAYS_MS[attempt - 1]),
				);
				continue;
			}
			console.error("[cms-runtime] public request failed:", {
				attempt,
				detail,
			});
			return cmsTemporarilyUnavailableResponse();
		}
	}
}
