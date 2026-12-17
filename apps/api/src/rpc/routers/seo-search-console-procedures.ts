import { updateApp } from "@tedix/db/queries/app-records";
import type { AppMetadata } from "@tedix/db/schema/apps";
import { requireAppForOrg } from "../app-scope";
import { type OrgContext, withOrg } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import {
	claimSiteVerification,
	getGscAccessToken,
	googleFetch,
	type GoogleVerificationMethod,
	type GoogleVerificationSiteType,
	GSC_BASE,
	gscFetch,
	inferVerificationMethod,
	requestSiteVerificationToken,
	resolveVerificationSite,
	SV_BASE,
	WMT_BASE,
} from "./google-search-console";
import { authedOs } from "./seo-procedure-builder";

function getAppMetadata(app: { metadata: unknown }): AppMetadata {
	const raw = app.metadata;
	if (!raw || typeof raw !== "object") return {} as AppMetadata;
	return raw as AppMetadata;
}

function resolveSiteUrl(
	app: { primaryDomain: string | null },
	metadata: AppMetadata,
	override: string | undefined,
): string {
	const fromConfig = metadata.seoConfig?.gscPropertyUrl;
	const fromDomain = app.primaryDomain ? `https://${app.primaryDomain}/` : null;
	const siteUrl = override || fromConfig || fromDomain;
	if (!siteUrl) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"No GSC property URL configured. Pass siteUrl, set seoConfig.gscPropertyUrl, or set the app's primaryDomain.",
		);
	}
	return siteUrl;
}

function nullableString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

export const querySearchAnalytics = authedOs.querySearchAnalytics
	.use(AUTHZ.appsRead)
	.use(withOrg)
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				appId: string;
				siteUrl?: string;
				startDate: string;
				endDate: string;
				dimensions?: ("page" | "query" | "date" | "country" | "device")[];
				rowLimit?: number;
				startRow?: number;
			};
			context: OrgContext;
		}) => {
			const orgId = context.organizationId;
			const app = await requireAppForOrg(context.db, orgId, input.appId);
			const metadata = getAppMetadata(app);
			const siteUrl = resolveSiteUrl(app, metadata, input.siteUrl);
			const accessToken = await getGscAccessToken(context, orgId);

			const url = `${WMT_BASE}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;
			const result = (await gscFetch(url, accessToken, {
				method: "POST",
				body: {
					startDate: input.startDate,
					endDate: input.endDate,
					dimensions: input.dimensions ?? [],
					rowLimit: input.rowLimit ?? 1000,
					startRow: input.startRow ?? 0,
				},
			})) as {
				rows?: Array<{
					keys?: string[];
					clicks?: number;
					impressions?: number;
					ctr?: number;
					position?: number;
				}>;
				responseAggregationType?: string;
			} | null;

			return {
				siteUrl,
				rows: result?.rows ?? [],
				responseAggregationType: result?.responseAggregationType,
			};
		},
	);

export const getIndexingStatus = authedOs.getIndexingStatus
	.use(AUTHZ.appsRead)
	.use(withOrg)
	.handler(
		async ({
			input,
			context,
		}: {
			input: { appId: string; urlInspect: string; siteUrl?: string };
			context: OrgContext;
		}) => {
			const orgId = context.organizationId;
			const app = await requireAppForOrg(context.db, orgId, input.appId);
			const metadata = getAppMetadata(app);
			const siteUrl = resolveSiteUrl(app, metadata, input.siteUrl);
			const accessToken = await getGscAccessToken(context, orgId);

			const url = `${GSC_BASE}/v1/urlInspection/index:inspect`;
			const result = (await gscFetch(url, accessToken, {
				method: "POST",
				body: {
					inspectionUrl: input.urlInspect,
					siteUrl,
				},
			})) as {
				inspectionResult?: {
					indexStatusResult?: {
						verdict?: string;
						coverageState?: string;
						lastCrawlTime?: string;
						pageFetchState?: string;
						robotsTxtState?: string;
					};
				};
			} | null;

			const idx = result?.inspectionResult?.indexStatusResult;
			const verdict = nullableString(idx?.verdict);
			return {
				indexed: verdict === "PASS",
				indexabilityVerdict: verdict,
				coverageState: nullableString(idx?.coverageState),
				lastCrawled: nullableString(idx?.lastCrawlTime),
				pageFetchState: nullableString(idx?.pageFetchState),
				robotsTxtState: nullableString(idx?.robotsTxtState),
				raw: (result ?? null) as never,
			};
		},
	);

export const listSitemaps = authedOs.listSitemaps
	.use(AUTHZ.appsRead)
	.use(withOrg)
	.handler(
		async ({
			input,
			context,
		}: {
			input: { appId: string; siteUrl?: string };
			context: OrgContext;
		}) => {
			const orgId = context.organizationId;
			const app = await requireAppForOrg(context.db, orgId, input.appId);
			const metadata = getAppMetadata(app);
			const siteUrl = resolveSiteUrl(app, metadata, input.siteUrl);
			const accessToken = await getGscAccessToken(context, orgId);

			const url = `${WMT_BASE}/sites/${encodeURIComponent(siteUrl)}/sitemaps`;
			const result = (await gscFetch(url, accessToken)) as {
				sitemap?: Array<{
					path?: string;
					lastSubmitted?: string;
					isPending?: boolean;
					isSitemapsIndex?: boolean;
					type?: string;
					lastDownloaded?: string;
					warnings?: string;
					errors?: string;
					contents?: unknown[];
				}>;
			} | null;

			const sitemaps =
				result?.sitemap?.map((s) => ({
					path: s.path ?? "",
					lastSubmitted: s.lastSubmitted ?? null,
					isPending: s.isPending,
					isSitemapsIndex: s.isSitemapsIndex,
					type: s.type,
					lastDownloaded: s.lastDownloaded ?? null,
					warnings: s.warnings != null ? Number(s.warnings) : undefined,
					errors: s.errors != null ? Number(s.errors) : undefined,
					contents: (s.contents ?? []) as never[],
				})) ?? [];

			return { siteUrl, sitemaps };
		},
	);

export const submitSitemap = authedOs.submitSitemap
	.use(AUTHZ.appsWrite)
	.use(withOrg)
	.handler(
		async ({
			input,
			context,
		}: {
			input: { appId: string; siteUrl?: string; sitemapUrl?: string };
			context: OrgContext;
		}) => {
			const orgId = context.organizationId;
			const app = await requireAppForOrg(context.db, orgId, input.appId);
			const metadata = getAppMetadata(app);
			const siteUrl = resolveSiteUrl(app, metadata, input.siteUrl);
			const sitemapUrl =
				input.sitemapUrl ||
				(app.primaryDomain
					? `https://${app.primaryDomain}/sitemap-index.xml`
					: null);
			if (!sitemapUrl) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"sitemapUrl required (app has no primaryDomain).",
				);
			}
			const accessToken = await getGscAccessToken(context, orgId);

			// Register the site in Search Console first (idempotent — no-ops if
			// already added). The /sitemaps PUT below 403s if the site isn't
			// yet a property, even when the SA is a verified owner.
			await googleFetch(
				`${WMT_BASE}/sites/${encodeURIComponent(siteUrl)}`,
				{
					method: "PUT",
					headers: { Authorization: `Bearer ${accessToken}` },
				},
				"GSC property registration",
			).catch(() => {
				/* tolerate — sitemap PUT below will surface any real auth issue */
			});

			const url = `${WMT_BASE}/sites/${encodeURIComponent(siteUrl)}/sitemaps/${encodeURIComponent(sitemapUrl)}`;
			await gscFetch(url, accessToken, { method: "PUT", expectJson: false });

			return { success: true as const, siteUrl, sitemapUrl };
		},
	);

export const verifyGoogle = authedOs.verifyGoogle
	.use(AUTHZ.appsWrite)
	.use(withOrg)
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				appId: string;
				siteUrl?: string;
				verificationMethod?: GoogleVerificationMethod;
				siteType?: GoogleVerificationSiteType;
			};
			context: OrgContext;
		}) => {
			const orgId = context.organizationId;
			const app = await requireAppForOrg(context.db, orgId, input.appId);
			const metadata = getAppMetadata(app);
			const resolvedSiteUrl = resolveSiteUrl(app, metadata, input.siteUrl);
			const method = inferVerificationMethod(
				resolvedSiteUrl,
				input.verificationMethod,
			);
			const site = resolveVerificationSite(
				resolvedSiteUrl,
				method,
				input.siteType,
			);
			const accessToken = await getGscAccessToken(context, orgId);

			// First, try the actual claim — POST to siteVerification/webResource
			// with the chosen verification method. This is the real ownership
			// grant. Idempotent — calling again on an already-owned property
			// returns 200.
			const claim = await claimSiteVerification(site, method, accessToken);
			if (claim.ok) {
				return {
					verified: true,
					method,
					siteType: site.type,
					siteUrl: site.gscSiteUrl,
				};
			}

			// Fall back to a sites.get probe — covers the case where ownership
			// was granted out-of-band (e.g. someone added the SA email as Owner
			// in the GSC UI, no claim POST needed).
			const url = `${WMT_BASE}/sites/${encodeURIComponent(site.gscSiteUrl)}`;
			let verified = false;
			try {
				const result = (await gscFetch(url, accessToken)) as {
					permissionLevel?: string;
					siteUrl?: string;
				} | null;
				const perm = result?.permissionLevel ?? "";
				verified = perm === "siteOwner" || perm === "siteFullUser";
			} catch {
				verified = false;
			}

			return {
				verified,
				method,
				siteType: site.type,
				siteUrl: site.gscSiteUrl,
			};
		},
	);

/**
 * Request a verification token from Google for the given siteUrl and persist
 * it to `app.metadata.seoConfig.googleVerifications[siteUrl]`. The caller is
 * responsible for ensuring the meta tag is rendered on the public site
 * before invoking `verifyGoogle` to claim ownership.
 */
export const registerGoogleProperty = authedOs.registerGoogleProperty
	.use(AUTHZ.appsWrite)
	.use(withOrg)
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				appId: string;
				siteUrl?: string;
				verificationMethod?: GoogleVerificationMethod;
				siteType?: GoogleVerificationSiteType;
			};
			context: OrgContext;
		}) => {
			const orgId = context.organizationId;
			const app = await requireAppForOrg(context.db, orgId, input.appId);
			const metadata = getAppMetadata(app);
			const resolvedSiteUrl = resolveSiteUrl(app, metadata, input.siteUrl);
			const method = inferVerificationMethod(
				resolvedSiteUrl,
				input.verificationMethod,
			);
			const site = resolveVerificationSite(
				resolvedSiteUrl,
				method,
				input.siteType,
			);
			const accessToken = await getGscAccessToken(context, orgId);

			const token = await requestSiteVerificationToken(
				site,
				method,
				accessToken,
			);

			// Keep verification tokens per site property, such as tedix.dev
			// and tedix.dev/blog. The single-string field holds the apex token.
			const prevSeo = (metadata.seoConfig ?? {}) as {
				googleVerification?: string;
				googleVerifications?: Record<string, string>;
				indexNowKey?: string;
				gscPropertyUrl?: string;
			};
			const apexUrl = app.primaryDomain
				? `https://${app.primaryDomain}/`
				: null;

			const nextVerifications = {
				...prevSeo.googleVerifications,
				[site.gscSiteUrl]: token,
			};
			const nextApexToken =
				method === "META" && apexUrl && apexUrl === site.gscSiteUrl
					? token
					: (prevSeo.googleVerification ?? undefined);

			const updatedMetadata: AppMetadata = {
				...metadata,
				seoConfig: {
					...prevSeo,
					googleVerification: nextApexToken,
					googleVerifications: nextVerifications,
				},
			};
			const updated = await updateApp(context.db, input.appId, {
				metadata: updatedMetadata,
			});
			if (!updated) {
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					"Failed to persist verification token to app seoConfig",
				);
			}

			return {
				success: true as const,
				siteUrl: site.gscSiteUrl,
				siteType: site.type,
				verificationMethod: method,
				token,
				metaTag:
					method === "META"
						? `<meta name="google-site-verification" content="${token}">`
						: null,
				dnsTxtRecord: method === "DNS_TXT" ? token : null,
				message:
					method === "META"
						? "Token persisted. Render this meta tag on the public site, then call verify_google_property to claim ownership."
						: "DNS TXT token issued. Publish this TXT record, then call verify_google_property with verificationMethod=DNS_TXT.",
			};
		},
	);

export const getStatus = authedOs.getStatus
	.use(AUTHZ.appsRead)
	.use(withOrg)
	.handler(
		async ({
			input,
			context,
		}: {
			input: { appId: string };
			context: OrgContext;
		}) => {
			const orgId = context.organizationId;
			const app = await requireAppForOrg(context.db, orgId, input.appId);
			const metadata = getAppMetadata(app);
			const seoConfig = metadata.seoConfig ?? {};

			let siteUrl: string | null = null;
			try {
				siteUrl = resolveSiteUrl(app, metadata, undefined);
			} catch {
				// No property configured yet — return a partial status.
				return {
					verified: false,
					propertyUrl: null,
					lastSubmittedSitemap: null,
					indexedPageCount: null,
					seoConfig: {
						googleVerification: seoConfig.googleVerification ?? null,
						indexNowKey: seoConfig.indexNowKey ?? null,
						gscPropertyUrl: seoConfig.gscPropertyUrl ?? null,
					},
				};
			}

			let accessToken: string;
			try {
				accessToken = await getGscAccessToken(context, orgId);
			} catch {
				return {
					verified: false,
					propertyUrl: siteUrl,
					lastSubmittedSitemap: null,
					indexedPageCount: null,
					seoConfig: {
						googleVerification: seoConfig.googleVerification ?? null,
						indexNowKey: seoConfig.indexNowKey ?? null,
						gscPropertyUrl: seoConfig.gscPropertyUrl ?? null,
					},
				};
			}

			// Fan out: site permission check, sitemap list, 28-day analytics page count
			const sitesUrl = `${WMT_BASE}/sites/${encodeURIComponent(siteUrl)}`;
			const sitemapsUrl = `${WMT_BASE}/sites/${encodeURIComponent(siteUrl)}/sitemaps`;
			const analyticsUrl = `${WMT_BASE}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;

			const today = new Date();
			const end = today.toISOString().slice(0, 10);
			const startDt = new Date(today.getTime() - 28 * 24 * 60 * 60 * 1000);
			const start = startDt.toISOString().slice(0, 10);

			const [siteRes, sitemapsRes, analyticsRes] = await Promise.allSettled([
				gscFetch(sitesUrl, accessToken),
				gscFetch(sitemapsUrl, accessToken),
				gscFetch(analyticsUrl, accessToken, {
					method: "POST",
					body: {
						startDate: start,
						endDate: end,
						dimensions: ["page"],
						rowLimit: 25000,
					},
				}),
			]);

			let verified = false;
			if (siteRes.status === "fulfilled") {
				const r = siteRes.value as { permissionLevel?: string } | null;
				const perm = r?.permissionLevel ?? "";
				verified = perm === "siteOwner" || perm === "siteFullUser";
			}

			let lastSubmittedSitemap: {
				path: string;
				lastSubmitted: string | null;
			} | null = null;
			if (sitemapsRes.status === "fulfilled") {
				const r = sitemapsRes.value as {
					sitemap?: Array<{ path?: string; lastSubmitted?: string }>;
				} | null;
				const list = r?.sitemap ?? [];
				if (list.length > 0) {
					const sorted = [...list].sort((a, b) => {
						const at = a.lastSubmitted ? Date.parse(a.lastSubmitted) : 0;
						const bt = b.lastSubmitted ? Date.parse(b.lastSubmitted) : 0;
						return bt - at;
					});
					const top = sorted[0];
					if (top) {
						lastSubmittedSitemap = {
							path: top.path ?? "",
							lastSubmitted: top.lastSubmitted ?? null,
						};
					}
				}
			}

			let indexedPageCount: number | null = null;
			if (analyticsRes.status === "fulfilled") {
				const r = analyticsRes.value as { rows?: unknown[] } | null;
				indexedPageCount = r?.rows?.length ?? 0;
			}

			return {
				verified,
				propertyUrl: siteUrl,
				lastSubmittedSitemap,
				indexedPageCount,
				seoConfig: {
					googleVerification: seoConfig.googleVerification ?? null,
					indexNowKey: seoConfig.indexNowKey ?? null,
					gscPropertyUrl: seoConfig.gscPropertyUrl ?? null,
				},
			};
		},
	);

export const configure = authedOs.configure
	.use(AUTHZ.appsWrite)
	.use(withOrg)
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				appId: string;
				googleVerification?: string | null;
				indexNowKey?: string | null;
				gscPropertyUrl?: string | null;
			};
			context: OrgContext;
		}) => {
			const orgId = context.organizationId;
			const app = await requireAppForOrg(context.db, orgId, input.appId);
			const existing = getAppMetadata(app);
			const prevSeo = existing.seoConfig ?? {};

			const next = {
				...prevSeo,
				googleVerification:
					input.googleVerification === undefined
						? prevSeo.googleVerification
						: (input.googleVerification ?? undefined),
				indexNowKey:
					input.indexNowKey === undefined
						? prevSeo.indexNowKey
						: (input.indexNowKey ?? undefined),
				gscPropertyUrl:
					input.gscPropertyUrl === undefined
						? prevSeo.gscPropertyUrl
						: (input.gscPropertyUrl ?? undefined),
			};

			const updatedMetadata: AppMetadata = {
				...existing,
				seoConfig: next,
			};

			const updated = await updateApp(context.db, input.appId, {
				metadata: updatedMetadata,
			});
			if (!updated) {
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					"Failed to update app seoConfig",
				);
			}

			return {
				success: true as const,
				seoConfig: {
					googleVerification: next.googleVerification ?? null,
					indexNowKey: next.indexNowKey ?? null,
					gscPropertyUrl: next.gscPropertyUrl ?? null,
				},
			};
		},
	);

/**
 * Remove a property from Google Search Console. Idempotent — returns
 * `removed: false` (with reason) when the property doesn't exist or the
 * SA isn't an owner. Useful when retiring customer subdomains so Google
 * stops reporting analytics/coverage for dead URLs.
 *
 * Two API calls (best-effort — both surface as 404 once the property is gone):
 * 1. webmasters/v3/sites/{siteUrl}  DELETE  — removes the property
 * 2. siteVerification/v1/webResource/{id} DELETE — relinquishes verification
 *    (only attempted if the property existed; we look up the resource id first)
 */
export const deleteGoogleProperty = authedOs.deleteGoogleProperty
	.use(AUTHZ.appsWrite)
	.use(withOrg)
	.handler(
		async ({
			input,
			context,
		}: {
			input: { appId: string; siteUrl?: string; releaseVerification?: boolean };
			context: OrgContext;
		}) => {
			const orgId = context.organizationId;
			const app = await requireAppForOrg(context.db, orgId, input.appId);
			const metadata = getAppMetadata(app);
			const siteUrl = resolveSiteUrl(app, metadata, input.siteUrl);
			const verificationSite = resolveVerificationSite(
				siteUrl,
				inferVerificationMethod(siteUrl),
			);
			const accessToken = await getGscAccessToken(context, orgId);

			// 1) Remove the GSC property
			const gscResp = await googleFetch(
				`${WMT_BASE}/sites/${encodeURIComponent(siteUrl)}`,
				{
					method: "DELETE",
					headers: { Authorization: `Bearer ${accessToken}` },
				},
				"GSC property deletion",
			);
			const gscRemoved = gscResp.ok || gscResp.status === 204;
			const gscStatus = gscResp.status;

			// 2) Optionally relinquish siteVerification ownership too. We need
			//    to look up the webResource id first via webResource.list.
			let verificationReleased = false;
			let verificationStatus: number | null = null;
			if (input.releaseVerification ?? true) {
				try {
					const listResp = await googleFetch(
						`${SV_BASE}/webResource`,
						{ headers: { Authorization: `Bearer ${accessToken}` } },
						"siteVerification resource listing",
					);
					if (listResp.ok) {
						const listBody = (await listResp.json()) as {
							items?: Array<{ id?: string; site?: { identifier?: string } }>;
						};
						const match = listBody.items?.find(
							(it) =>
								it.site?.identifier === siteUrl ||
								it.site?.identifier === verificationSite.identifier,
						);
						if (match?.id) {
							const delResp = await googleFetch(
								`${SV_BASE}/webResource/${encodeURIComponent(match.id)}`,
								{
									method: "DELETE",
									headers: { Authorization: `Bearer ${accessToken}` },
								},
								"siteVerification resource deletion",
							);
							verificationStatus = delResp.status;
							verificationReleased = delResp.ok || delResp.status === 204;
						}
					}
				} catch {
					/* tolerate — primary GSC removal is what matters */
				}
			}

			// 3) Clean up persisted token for this site so future register calls
			//    request a fresh one.
			const prevSeo = (metadata.seoConfig ?? {}) as {
				googleVerification?: string;
				googleVerifications?: Record<string, string>;
				indexNowKey?: string;
				gscPropertyUrl?: string;
			};
			if (prevSeo.googleVerifications?.[siteUrl]) {
				const next = { ...prevSeo.googleVerifications };
				delete next[siteUrl];
				await updateApp(context.db, input.appId, {
					metadata: {
						...metadata,
						seoConfig: { ...prevSeo, googleVerifications: next },
					},
				});
			}

			return {
				success: true as const,
				siteUrl,
				gscRemoved,
				gscStatus,
				verificationReleased,
				verificationStatus,
			};
		},
	);
