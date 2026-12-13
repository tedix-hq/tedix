import type { Env } from "./env";
import {
	getCmsSiteByActiveWwwAlias,
	getCmsSiteBySlug,
} from "@tedix/db/queries/cms-sites";
import type { PageCacheRevisions } from "./native-page-cache";
import type { TenantBundle } from "@tedix/db/schema/tenant-bundles";
import { cmsRuntimePlatformHosts } from "./platform-hosts";
import {
	marketingResponse,
	isMarketingHost,
	redirectLegacyMarketingBlog,
	isMarketingContactPath,
} from "./marketing";
import {
	wwwCompanionRedirect,
	resolveSlug,
	lookupOrg,
	shouldRedirectCmsOriginRequest,
	originRobotsResponse,
	isOriginRedirectablePath,
	canonicalPublicUrl,
	normalizePublicProxyRequest,
	isSoftNotFound,
	effectiveRequestHost,
	type OrgInfo,
	dropRetiredHotThemeLink,
	canonicalizeSitemapUrls,
	sitemapUsesTrailingSlash,
	patchReverseProxyHtml,
	withLeadAttribution,
	patchReverseProxyLocation,
	applyEdgeResponseHeaders,
	isWwwCompanionPublicPath,
} from "./public-proxy";
import {
	databaseDeprovisionAdminResponse,
	databaseContentRowsAdminResponse,
	databaseRecoverAdminResponse,
	databaseStorageAdminResponse,
	databaseSchemaDiagnosticResponse,
	mediaBucketAdminResponse,
	databaseRecoveryBookmarkAdminResponse,
} from "./database-admin";
import {
	DATABASE_RECOVERY_BOOKMARK_ADMIN_PATH,
	verifyInternalCmsRequest,
	jsonResponse,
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
import {
	lookupUniqueRecoveryBundle,
	lookupActiveBundle,
} from "./tenant-bundles";
import {
	cmsRecoveryAdminResponse,
	cmsSiteRestoreAdminResponse,
} from "./recovery-admin";
import { type ParentSpans, span, parentServerTiming } from "./tenant-timing";
import {
	hasAttestedCmsHumanIdentity,
	deriveTenantHumanAuthKey,
	forwardCmsHumanAssertion,
} from "./tenant-human-auth";
import {
	handleCmsSessionBroker,
	withCmsProductSession,
	diagnoseCmsProductSession,
	diagnoseCmsTenantRejection,
} from "./session-broker";
import {
	databaseRuntimeAdminResponse,
	tenantLoaderRecovery,
	getTenantEntrypoint,
} from "./tenant-entrypoint";
import {
	applyEdgeCacheHeaders,
	applyContentSignal,
} from "./edge-cache-headers";
import { withCmsAgentDiscoveryLinks } from "./agent-discovery";
import {
	handleWebMcpRequest,
	ensureWebMcpBridge,
	isWebMcpRequestPath,
} from "./webmcp";
import {
	publicAssetCacheEligible,
	publicAssetCacheRequest,
	publicAssetClientResponse,
} from "./tenant-public-cache";
import {
	IMAGE_ENDPOINT_ROUTE,
	tenantMediaKeyFromHref,
	imageTransformResponse,
} from "./tenant-media";
import type { TenantCachedAssetProps } from "./tenant-storage";
import { parseTransformParams } from "emdash/media/image-endpoint";
import { staticAssetResponse } from "./static-assets";
import { isCmsDeployProbe, serveCmsDeployProbe } from "./deploy-probe";
import { cmsQueryDb } from "./core-store";
import { getCmsRestoreEpoch } from "@tedix/db/queries/cms-restore-fences";
import {
	cmsRestoreFenceResponse,
	CmsRestoreFenceUnavailableError,
	cmsTemporarilyUnavailableResponse,
	withCmsRestoreResponsePermit,
	withSharedCmsRestorePermit,
	leasedCmsRestorePermitQueries,
} from "./tenant-restore-fence";
import {
	pageCacheEligible,
	pageCacheKey,
	cachedTenantPage,
	anonymousPageRequest,
	usesPublicPageQueryAllowlist,
	type PageCacheIdentity,
	matchTenantPage,
	pageCacheHit,
	publicPageRequestKey,
} from "./tenant-page-cache";
import {
	deriveTenantInternalAuthToken,
	rewriteTenantInternalAuthHeader,
} from "./tenant-internal-auth";
import { tenantRuntimeCacheKey } from "./tenant-cache-key";
import { fetchWithTenantLoaderRecovery } from "./tenant-loader-recovery";
import { protectLeadFormIp } from "./lead-ip-hash";
import { serializeException } from "@tedix/worker-kit/logger";
import {
	publicRestorePermitQueries,
	publicRestorePermitEligible,
} from "./public-restore-permits";
import {
	PUBLISHED_FALLBACK_ADMIN_PATH,
	publishedFallback,
	publishedFallbackSlug,
	savePublishedPage,
} from "./published-fallback";
import { THEME_PREVIEW_PATH } from "@tedix/provisioning/cms-theme-candidate";
import { serveThemePreview } from "./theme-preview";
import { themePreviewEntrypoint } from "./theme-preview-entrypoint";
import { sweepCmsRestorePermitLeases } from "./cms-restore-permit-leases";
import {
	POPPY_DISCOVERY_PATH,
	loadPoppyDiscovery,
	poppyDiscoveryResponse,
} from "./poppy-discovery";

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
	// Deprovision pauses the site before invoking these service-only routes.
	// They must remain reachable even when public tenant routing is disabled.
	const databaseDeprovision = await databaseDeprovisionAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (databaseDeprovision) return databaseDeprovision;

	const databaseContentRows = await databaseContentRowsAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (databaseContentRows) return databaseContentRows;

	const databaseRecover = await databaseRecoverAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (databaseRecover) return databaseRecover;

	const databaseStorage = await databaseStorageAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (databaseStorage) return databaseStorage;
	const schemaDiagnostic = await databaseSchemaDiagnosticResponse({
		env,
		request,
		slug,
		url,
	});
	if (schemaDiagnostic) return schemaDiagnostic;

	const mediaBucketAdmin = await mediaBucketAdminResponse({
		accountId,
		env,
		r2Token,
		request,
		slug,
		url,
	});
	if (mediaBucketAdmin) return mediaBucketAdmin;

	if (url.pathname === DATABASE_RECOVERY_BOOKMARK_ADMIN_PATH) {
		if (!(await verifyInternalCmsRequest(request, env))) {
			return jsonResponse(
				{ ok: false, error: "unauthorized" },
				{ status: 401 },
			);
		}
		const activeSite = await lookupOrg(env, slug, true);
		if (!activeSite) {
			return jsonResponse(
				{ ok: false, error: "active CMS site required" },
				{ status: 404 },
			);
		}
		const bundle = await lookupUniqueRecoveryBundle(env, slug);
		return (await databaseRecoveryBookmarkAdminResponse({
			env,
			request,
			slug,
			url,
			siteId: activeSite.siteId,
			bundle,
			readCurrentBundle: () => lookupUniqueRecoveryBundle(env, slug),
		}))!;
	}
	const recoveryAdmin = await cmsRecoveryAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (recoveryAdmin) return recoveryAdmin;
	const siteRestoreAdmin = await cmsSiteRestoreAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (siteRestoreAdmin) return siteRestoreAdmin;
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

	if (request.method === "GET" || request.method === "HEAD") {
		if (shouldRedirectCmsOriginRequest(request, url, env, org)) {
			// authz: public — public tenant-site robots.txt.
			if (url.pathname === "/robots.txt") {
				return applyEdgeCacheHeaders(
					originRobotsResponse(org),
					request.method,
					url.pathname,
				);
			}
			// authz: public — not a route: canonical-origin redirect for public GET/HEAD site pages.
			if (
				isOriginRedirectablePath(url.pathname) ||
				(isMarketingHost(url.hostname, env) &&
					!url.pathname.startsWith("/_") &&
					!url.pathname.startsWith("/api/"))
			) {
				const redirectTarget = canonicalPublicUrl(
					org,
					url.pathname,
					url.search,
				);
				if (redirectTarget) {
					return applyEdgeCacheHeaders(
						withCmsAgentDiscoveryLinks(
							Response.redirect(redirectTarget, 301),
							org,
						),
						request.method,
						url.pathname,
					);
				}
			}
		}
	}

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
	// See ./webmcp.ts for the bridge script contract and tool implementation.
	const webMcp = await handleWebMcpRequest(
		normalizedRequest,
		org,
		tenantUrl.pathname,
		env.WEBMCP_RATE_LIMITER,
	);
	if (webMcp) return webMcp;
	// Dispatched without a restore permit, so it must never reach tenant code.
	if (webMcpOnly) return new Response("Not Found", { status: 404 });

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
		let tenantRequest = normalizedRequest;
		const prepareTenant = async () => {
			const internalAuthToken = await deriveTenantInternalAuthToken(
				env.CMS_INTERNAL_AUTH_TOKEN,
				slug,
				bundle.version,
				restoreEpoch,
			);
			const humanAuthKey =
				org.humanAssertionBundleEtag === bundle.etag
					? await deriveTenantHumanAuthKey({
							sharedToken: env.CMS_INTERNAL_AUTH_TOKEN,
							siteId: org.siteId,
							slug,
							bundleEtag: bundle.etag,
						})
					: undefined;
			const tenantEntrypointArgs = {
				invocation: "fetch" as const,
				accountId,
				r2Token,
				bundle,
				internalAuthToken,
				humanAuthKey,
				org,
				slug,
				restoreEpoch,
				spans,
			};
			// Publication must also discard EmDash's isolate-lifetime settings cache.
			const baseLoaderKey = `${tenantRuntimeCacheKey(slug, bundle, org, env, publicPageEligible ? pageRevision : undefined)}@restore:${restoreEpoch}`;
			const fetchTenant = (tenantFetchRequest: Request) =>
				fetchWithTenantLoaderRecovery(
					tenantFetchRequest,
					baseLoaderKey,
					tenantLoaderRecovery,
					(loaderKey) =>
						getTenantEntrypoint(env, ctx, tenantEntrypointArgs, loaderKey),
					() => {
						console.warn("[cms-runtime] tenant loader clone version retry", {
							tenant: slug,
						});
					},
				);

			// Authenticate the Studio internal-auth header here, in the parent that
			// owns the shared secret, and hand the isolate only its own derived
			// value. See ./tenant-internal-auth.
			tenantRequest = rewriteTenantInternalAuthHeader(normalizedRequest, {
				sharedToken: env.CMS_INTERNAL_AUTH_TOKEN,
				tenantToken: internalAuthToken,
			});
			tenantRequest = await forwardCmsHumanAssertion({
				original: normalizedPublicRequest,
				tenantRequest,
				sharedToken: env.CMS_INTERNAL_AUTH_TOKEN,
				key: humanAuthKey,
				expected: {
					siteId: org.siteId,
					slug,
					bundleEtag: bundle.etag,
					tenantId: org.descopeTenantId,
				},
			});
			const protectedTenantRequest = await protectLeadFormIp(tenantRequest, {
				originalRequest: request,
				secret: env.LEAD_FORM_IP_HASH_HMAC_KEY,
				slug,
			});
			if (protectedTenantRequest instanceof Response) {
				return protectedTenantRequest;
			}
			tenantRequest = protectedTenantRequest;

			return fetchTenant;
		};
		let prepared: Awaited<ReturnType<typeof prepareTenant>> | undefined;
		// Every tenant dispatch goes through here, so the isolate only ever sees
		// the request after internal-auth and lead-IP de-scoping.
		const renderTenant = async (
			select: (protectedRequest: Request) => Request = (r) => r,
		): Promise<Response> => {
			prepared ??= await prepareTenant();
			if (prepared instanceof Response) return prepared;
			return prepared(select(tenantRequest));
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
			if (isSoftNotFound(loaderResponse, tenantRequest)) {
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

		const brokerDiagnostic = diagnoseCmsProductSession(request, env, {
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

async function finishTenantResponse(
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

interface WarmMarketingPage {
	key: string;
	revisions: PageCacheRevisions;
	tenantUrl: string;
	requestHost: string;
	org: OrgInfo;
	identity: Pick<PageCacheIdentity, "siteId" | "slug" | "restoreEpoch">;
}

// The short routing snapshot is usable only while the existing durable
// restore reservation admits a borrower in the same epoch.
const MARKETING_ROUTE_TTL_MS = 5_000;
const MAX_WARM_MARKETING_PAGES = 256;
const warmMarketingPages = new Map<
	string,
	{
		page: WarmMarketingPage;
		expiresAt: number;
	}
>();
// Emdash's types pull in lib.dom, whose CacheStorage lacks `default`.
function tenantPageCache(): Cache {
	return (caches as unknown as { default: Cache }).default;
}

async function serveWarmMarketingPage(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	routeKey: string,
): Promise<Response | undefined> {
	const snapshot = warmMarketingPages.get(routeKey);
	if (!snapshot || snapshot.expiresAt <= Date.now()) return;
	const { page } = snapshot;
	const cached = await matchTenantPage(
		tenantPageCache(),
		new Request(page.key),
		page.revisions,
	);
	if (!cached) return;
	const hit = pageCacheHit(cached, Date.now());
	if (
		!hit.fresh ||
		!hit.response.headers.get("Content-Type")?.startsWith("text/html") ||
		snapshot.expiresAt <= Date.now()
	) {
		void hit.response.body?.cancel();
		return;
	}
	const queries = publicRestorePermitQueries(
		(task) => ctx.waitUntil(task),
		true,
		(error) => ctx.abort(error),
	);
	const permitted = await withCmsRestoreResponsePermit(
		cmsQueryDb(env),
		page.identity,
		() =>
			finishTenantResponse(
				hit.response,
				request,
				env,
				page.org,
				new URL(page.tenantUrl),
				page.requestHost,
				{},
				page.identity.restoreEpoch,
			),
		queries,
	);
	if (permitted.admitted) return permitted.value;
	void hit.response.body?.cancel();
}

/** Pauses between failed routing and admission checks for GET and HEAD. */
const PUBLIC_SERVE_RETRY_DELAYS_MS = [250, 750, 1500];
const PUBLIC_SERVE_ATTEMPTS = PUBLIC_SERVE_RETRY_DELAYS_MS.length + 1;

/** Bounded error text for logs: message plus nested causes, no stack. */
function describePublicServeError(error: unknown): string {
	const parts: string[] = [];
	let current: unknown = error;
	for (let depth = 0; current && depth < 4; depth++) {
		if (current instanceof Error) {
			parts.push(`${current.name}: ${current.message}`);
			current = current.cause;
		} else {
			parts.push(String(current));
			break;
		}
	}
	return parts.join(" <- ").slice(0, 400);
}

function isCmsDatabaseUnavailable(error: unknown): boolean {
	let current = error;
	for (let depth = 0; current && depth < 4; depth++) {
		if (current instanceof CmsRestoreFenceUnavailableError) return true;
		if (
			/\bD1\b|D1_ERROR|SQLITE|Requests queued for too long/i.test(
				current instanceof Error ? current.message : String(current),
			)
		)
			return true;
		current = current instanceof Error ? current.cause : null;
	}
	return false;
}

export async function handleCmsRequest(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
): Promise<Response> {
	const url = new URL(request.url);
	if (url.pathname === PUBLISHED_FALLBACK_ADMIN_PATH) {
		if (
			request.method !== "POST" ||
			!(await verifyInternalCmsRequest(request, env))
		)
			return new Response("Unauthorized", { status: 401 });
		const input = (await request.json()) as {
			slug: string;
			action: "ticket" | "block" | "unblock";
			token: string;
			generation?: string;
		};
		if (
			!/^[a-z0-9][a-z0-9-]{0,62}$/.test(input.slug) ||
			!["ticket", "block", "unblock"].includes(input.action) ||
			!["lifecycle", "deprovision"].includes(input.token)
		)
			return new Response("Invalid fallback control", { status: 400 });
		const result = await publishedFallback(env, input.slug).publishedFallback(
			input.slug,
			input.action === "ticket"
				? { action: "ticket" }
				: {
						action: input.action,
						token: input.token,
						generation: input.generation,
					},
		);
		return Response.json({ success: true, generation: result.generation });
	}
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
	const fallbackSlug = publishedFallbackSlug(request, env);
	const fallback = fallbackSlug ? publishedFallback(env, fallbackSlug) : null;
	const fallbackKey = JSON.stringify([
		request.url,
		request.headers.get("accept"),
		request.headers.get("accept-language"),
		request.headers.get("accept-encoding"),
	]);
	const ticket =
		fallback && fallbackSlug
			? await fallback
					.publishedFallback(fallbackSlug, { action: "ticket" })
					.catch(() => null)
			: null;
	const readFallback = async (): Promise<Response | null> => {
		if (!fallback || !fallbackSlug) return null;
		const saved = await fallback
			.publishedFallback(fallbackSlug, { action: "read", key: fallbackKey })
			.catch(() => null);
		if (!saved?.page) return null;
		const headers = new Headers(saved.page.headers);
		headers.set("Cache-Control", "no-store");
		headers.set("X-Tedix-Page-Cache", "OUTAGE");
		return new Response(request.method === "HEAD" ? null : saved.page.body, {
			headers,
		});
	};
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
					? (page) => {
							if (
								!usesPublicPageQueryAllowlist(page.org.templateSlug) ||
								page.identity.siteId !== identity.siteId ||
								expiresAt <= Date.now() ||
								(warmMarketingPages.get(routeKey)?.expiresAt ?? 0) > expiresAt
							)
								return;
							if (
								warmMarketingPages.size >= MAX_WARM_MARKETING_PAGES &&
								!warmMarketingPages.has(routeKey)
							) {
								const first = warmMarketingPages.keys().next();
								if (!first.done) warmMarketingPages.delete(first.value);
							}
							warmMarketingPages.set(routeKey, { page, expiresAt });
						}
					: undefined,
			);
		const restoreQueries = publicRestorePermitEligible(request)
			? () =>
					publicRestorePermitQueries(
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
				waitUntil: (task) => ctx.waitUntil(task),
				abort: (error) => ctx.abort(error),
			}),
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
				const saved = await readFallback();
				if (saved) {
					void response.body?.cancel();
					return saved;
				}
			}
			if (
				fallback &&
				fallbackSlug &&
				ticket?.generation &&
				request.method === "GET"
			) {
				ctx.waitUntil(
					savePublishedPage(response, (page) =>
						fallback.publishedFallback(fallbackSlug, {
							action: "save",
							key: fallbackKey,
							generation: ticket.generation!,
							page,
						}),
					).catch((error) =>
						console.error(
							"[cms-runtime] published fallback save failed",
							error,
						),
					),
				);
			}
			return response;
		} catch (error) {
			const detail = describePublicServeError(error);
			if (isCmsDatabaseUnavailable(error)) {
				const saved = await readFallback();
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
