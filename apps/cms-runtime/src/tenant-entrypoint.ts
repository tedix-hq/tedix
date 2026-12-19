import {
	type BundleDatabaseAdapterReport,
	loadBundleModules,
	TENANT_RUNTIME_ENTRYPOINT_MODULE,
	tenantRuntimeEntrypointModule,
	lookupActiveBundle,
	detectBundleDatabaseAdapter,
} from "./tenant-bundles";
import { TenantLoaderRecovery } from "./tenant-loader-recovery";
import type { Env } from "./env";
import type { TenantBundle } from "@tedix/db/schema/tenant-bundles";
import type { OrgInfo } from "./cms-org-info";
import { publicOriginFrom } from "./public-proxy";
import { type ParentSpans, span } from "./tenant-timing";
import {
	withDynamicWorkerLoaderDiagnostics,
	recordDynamicWorkerLoaderFactory,
} from "@tedix/tedi-codemode-core/model-authored-code-loader";
import {
	tenantRuntimeCacheKey,
	resolveTenantPlatformApiUrl,
} from "./tenant-cache-key";
import { tenantAiSearchInstanceId } from "./tenant-ai-search-policy";
import { deriveTenantEmdashEncryptionKeys } from "./tenant-emdash-encryption";
import {
	DATABASE_RUNTIME_ADMIN_PATH,
	verifyInternalCmsRequest,
	jsonResponse,
} from "./internal-admin-http";

export const tenantLoaderRecovery = new TenantLoaderRecovery();

/** An absent or mismatched site ID keeps registry execution off by default. */
export function tenantPluginCanaryEnabled(
	canarySiteId: string | undefined,
	siteId: string,
): boolean {
	return !!canarySiteId && canarySiteId === siteId;
}

export function getTenantEntrypoint(
	env: Env,
	ctx: ExecutionContext,
	args: {
		accountId: string;
		r2Token: string;
		bundle: TenantBundle;
		/**
		 * Per-tenant derivation of CMS_INTERNAL_AUTH_TOKEN — see
		 * ./tenant-internal-auth. Deterministic in (shared secret, slug, bundle
		 * version, restore epoch), so the value baked into the isolate on a loader cache miss
		 * always matches what the request path rewrites the header to.
		 */
		internalAuthToken: string | undefined;
		humanAuthKey: string | undefined;
		org: OrgInfo;
		slug: string;
		restoreEpoch: number;
		spans: ParentSpans;
		invocation: "fetch" | "scheduled";
	},
	loaderKey?: string,
): Fetcher {
	const {
		accountId,
		r2Token,
		bundle,
		internalAuthToken,
		humanAuthKey,
		org,
		slug,
		restoreEpoch,
		spans,
	} = args;
	const pluginCanaryEnabled = tenantPluginCanaryEnabled(
		(env as Env & { CMS_PLUGIN_CANARY_SITE_ID?: string })
			.CMS_PLUGIN_CANARY_SITE_ID,
		org.siteId,
	);
	const loaderHost = {
		surface: "cms_tenant_runtime",
		reason:
			args.invocation === "scheduled"
				? "cms_tenant_scheduled"
				: "cms_tenant_fetch",
	} as const;
	const handle = withDynamicWorkerLoaderDiagnostics(env.LOADER, loaderHost).get(
		`${
			loaderKey ??
			tenantLoaderRecovery.snapshot(
				`${tenantRuntimeCacheKey(slug, bundle, org, env)}@restore:${restoreEpoch}`,
			).key
		}@plugin-host:${pluginCanaryEnabled ? "canary" : "off"}`,
		async () => {
			recordDynamicWorkerLoaderFactory(loaderHost);
			const { mainModule, modules } = await span(
				spans,
				"loader.factory.modules",
				() =>
					loadBundleModules(env, bundle.r2Prefix, {
						spans,
					}),
			);
			spans["loader.factory.moduleCount"] = Object.keys(modules).length;
			modules[TENANT_RUNTIME_ENTRYPOINT_MODULE] =
				tenantRuntimeEntrypointModule(mainModule);

			// Per-tenant RPC stubs. `ctx.exports.<Class>({ props })` returns a
			// Fetcher/stub that hydrates the receiving entrypoint with `props`.
			// See workers-types `LoopbackServiceStub`. The runtime `ctx.exports`
			// type is generic over `Cloudflare.GlobalProps['mainModule']`, but
			// the cross-file `mainModule: typeof import("./src/index")` plumbing
			// in worker-configuration.d.ts isn't reaching the call site in this
			// workspace's tsconfig. Re-shape via a narrow interface so call
			// sites are still type-checked.
			interface TenantStubFactories {
				CmsOutboundProxy(opts: {
					props: { siteId: string; slug: string; restoreEpoch: number };
				}): Fetcher;
				TenantEmDashDB(opts: {
					props: {
						name: string;
						siteId: string;
						slug: string;
						restoreEpoch: number;
					};
				}): Fetcher;
				TenantR2(opts: {
					props: {
						accountId: string;
						bucketName: string;
						token: string;
						siteId: string;
						slug: string;
						restoreEpoch: number;
					};
				}): Fetcher;
				TenantSession(opts: {
					props: { siteId: string; slug: string; restoreEpoch: number };
				}): Fetcher;
				TenantAiSearch(opts: {
					props: {
						instanceId: string;
						siteId: string;
						slug: string;
						restoreEpoch: number;
					};
				}): Fetcher;
				TenantPluginHost(opts: {
					props: {
						tenantSlug: string;
						siteId: string;
						bucketName: string;
						accountId: string;
						r2Token: string;
						restoreEpoch: number;
					};
				}): Fetcher;
				TenantRuntimeFailureTail(opts: { props: { slug: string } }): Fetcher;
			}
			const tenantExports = ctx.exports as unknown as TenantStubFactories;
			const tenantOutbound = tenantExports.CmsOutboundProxy({
				props: { siteId: org.siteId, slug, restoreEpoch },
			});
			const tenantR2 = tenantExports.TenantR2({
				props: {
					bucketName: org.r2BucketName,
					accountId,
					token: r2Token,
					siteId: org.siteId,
					slug,
					restoreEpoch,
				},
			});
			const tenantSession = tenantExports.TenantSession({
				props: { siteId: org.siteId, slug, restoreEpoch },
			});
			const tenantEmDashDB = tenantExports.TenantEmDashDB({
				props: { name: slug, siteId: org.siteId, slug, restoreEpoch },
			});
			const tenantAiSearch = tenantExports.TenantAiSearch({
				props: {
					instanceId: await tenantAiSearchInstanceId(slug),
					siteId: org.siteId,
					slug,
					restoreEpoch,
				},
			});
			const tenantPluginHost = pluginCanaryEnabled
				? tenantExports.TenantPluginHost({
						props: {
							tenantSlug: slug,
							siteId: org.siteId,
							bucketName: org.r2BucketName,
							accountId,
							r2Token,
							restoreEpoch,
						},
					})
				: null;
			return {
				compatibilityDate: "2026-05-14",
				compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
				mainModule: TENANT_RUNTIME_ENTRYPOINT_MODULE,
				modules,
				tails: [tenantExports.TenantRuntimeFailureTail({ props: { slug } })],
				globalOutbound: tenantOutbound,
				env: {
					DB_DO: tenantEmDashDB,
					MEDIA: tenantR2,
					SESSION: tenantSession,
					AI_SEARCH: tenantAiSearch,
					...(tenantPluginHost ? { PLUGIN_HOST: tenantPluginHost } : {}),
					// ASSETS binding intentionally omitted — Worker Loader doesn't
					// support Workers Assets. @astrojs/cloudflare calls env.ASSETS.fetch()
					// only for unmatched static paths; that TypeError is caught in the
					// loaderErr handler below and returned as 404.
					ORG_SLUG: slug,
					CMS_SITE_ID: org.siteId,
					SITE_TITLE: org.siteTitle,
					ENVIRONMENT: env.ENVIRONMENT,
					// Platform discovery defaults consumed by locked Tedix
					// Emdash plugins. Search Console verification and
					// robots policy are synced into native site:seo during
					// bundle deploy, not read from runtime env fallbacks.
					PLATFORM_BRANDING: org.brandingJson ?? "",
					PLATFORM_SOCIAL_LINKS: org.socialJson ?? "",
					// Tedix platform API base URL — used by trusted plugins
					// (e.g. emdash-newsletter) to call /rpc/tediEmail/sendEmail
					// from inside the tenant isolate. Falls back to the
					// per-environment default when PLATFORM_API_URL isn't set
					// on the cms-runtime Worker.
					PLATFORM_API_URL: resolveTenantPlatformApiUrl(env),
					// Descope project ID — required by the tenant's Descope auth
					// module (./src/auth/descope.ts) to validate admin JWTs.
					// Set via CF secret on this Worker; tenant reads via cloudflare:workers env.
					...(env.DESCOPE_PROJECT_ID
						? { DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID }
						: {}),
					...(env.DESCOPE_BASE_URL
						? { DESCOPE_BASE_URL: env.DESCOPE_BASE_URL }
						: {}),
					// Not the Worker-level shared secret. `internalAuthToken` is this
					// tenant's HMAC derivation of it; the parent verifies the real
					// secret and rewrites the inbound header to this value before
					// dispatch. A compromised tenant bundle therefore cannot read a
					// credential that authenticates against any other tenant. See
					// ./tenant-internal-auth.
					...(internalAuthToken
						? { CMS_INTERNAL_AUTH_TOKEN: internalAuthToken }
						: {}),
					...(humanAuthKey
						? {
								CMS_HUMAN_AUTH_KEY: humanAuthKey,
								CMS_HUMAN_AUTH_SITE_ID: org.siteId,
								CMS_HUMAN_AUTH_BUNDLE_ETAG: bundle.etag,
							}
						: {}),
					// Never forward the fleet key: tenant bundles only receive a
					// deterministic tenant-scoped derivative. Rotation preserves the
					// upstream new,old read-key order.
					...(env.EMDASH_ENCRYPTION_KEY
						? {
								EMDASH_ENCRYPTION_KEY: await deriveTenantEmdashEncryptionKeys(
									env.EMDASH_ENCRYPTION_KEY,
									org.siteId,
								),
							}
						: {}),
					DESCOPE_TENANT_ID: org.descopeTenantId,
					// Emdash config siteUrl is origin-only. Tenant route
					// prefixes are modeled by native collection urlPattern.
					...(publicOriginFrom(org.publicSiteUrl)
						? { SITE_URL: publicOriginFrom(org.publicSiteUrl)! }
						: {}),
					// Public origin/base URL. Native Emdash SEO plus
					// Tedix discovery routes emit against this host so
					// authority accrues to the customer's domain rather
					// than *.cms.tedix.dev.
					PUBLIC_SITE_URL: org.publicSiteUrl,
					// Reverse-proxy mount path for auxiliary discovery
					// routes. Keep it separate from SITE_URL so native
					// Emdash urlPattern remains the content URL source.
					PUBLIC_PATH_PREFIX: org.publicPathPrefix ?? "",
					// Per-org default locale. When set to a non-default
					// locale (e.g. "de"), the tenant middleware redirects
					// root-locale paths to `/{locale}/...` so German content
					// can live at the site root.
					DEFAULT_LOCALE: org.defaultLocale ?? "",
				},
			};
		},
	);

	return handle.getEntrypoint();
}

type ActiveBundleRuntimeReport = BundleDatabaseAdapterReport & {
	mainModule: string;
	moduleCount: number;
};

export interface DatabaseRuntimeAdminDependencies {
	lookupActiveBundle: typeof lookupActiveBundle;
	loadBundleModules: typeof loadBundleModules;
}

const DATABASE_RUNTIME_ADMIN_DEPENDENCIES: DatabaseRuntimeAdminDependencies = {
	lookupActiveBundle,
	loadBundleModules,
};

export async function databaseRuntimeAdminResponse(
	args: {
		env: Env;
		request: Request;
		slug: string;
		url: URL;
	},
	dependencies: DatabaseRuntimeAdminDependencies = DATABASE_RUNTIME_ADMIN_DEPENDENCIES,
): Promise<Response | null> {
	const { env, request, slug, url } = args;
	if (url.pathname !== DATABASE_RUNTIME_ADMIN_PATH) return null;

	if (!(await verifyInternalCmsRequest(request, env))) {
		return jsonResponse(
			{
				ok: false,
				error: env.CMS_INTERNAL_AUTH_TOKEN
					? "unauthorized"
					: "cms-runtime missing CMS_INTERNAL_AUTH_TOKEN",
			},
			{ status: 401 },
		);
	}

	if (!["GET", "HEAD"].includes(request.method)) {
		return jsonResponse(
			{ ok: false, error: "method not allowed" },
			{ status: 405, headers: { Allow: "GET, HEAD" } },
		);
	}

	const bundle = await dependencies.lookupActiveBundle(env, slug);
	let activeBundleReport: ActiveBundleRuntimeReport | null = null;
	if (bundle) {
		const { mainModule, modules } = await dependencies.loadBundleModules(
			env,
			bundle.r2Prefix,
		);
		activeBundleReport = {
			...detectBundleDatabaseAdapter(modules),
			mainModule,
			moduleCount: Object.keys(modules).length,
		};
	}

	return jsonResponse({
		ok: true,
		slug,
		databaseRuntime: {
			currentBackend: "durableObjects",
			durableObjectName: slug,
		},
		activeBundle: bundle
			? {
					version: bundle.version,
					r2Prefix: bundle.r2Prefix,
					etag: bundle.etag,
					mainModule: activeBundleReport?.mainModule ?? bundle.mainModule,
					moduleCount: activeBundleReport?.moduleCount ?? null,
					databaseAdapter: activeBundleReport?.adapter ?? "unknown",
					databaseAdapterEvidence: activeBundleReport?.evidence ?? [],
				}
			: null,
	});
}
