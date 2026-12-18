import { updateApp } from "@tedix/db/queries/app-records";
import type { AppMetadata } from "@tedix/db/schema/apps";
import { requireAppForOrg } from "../app-scope";
import { type OrgContext, withOrg } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import { getGscAccessToken } from "./google-search-console";
import { getAppMetadata, resolveSiteUrl } from "./seo-app-metadata";
import { authedOs } from "./seo-procedure-builder";
import {
	fetchSearchAnalytics,
	fetchSitemaps,
	hasPropertyAccess,
} from "./seo-search-console-queries";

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
			const today = new Date();
			const end = today.toISOString().slice(0, 10);
			const startDt = new Date(today.getTime() - 28 * 24 * 60 * 60 * 1000);
			const start = startDt.toISOString().slice(0, 10);

			const [siteRes, sitemapsRes, analyticsRes] = await Promise.allSettled([
				hasPropertyAccess(siteUrl, accessToken),
				fetchSitemaps(siteUrl, accessToken),
				fetchSearchAnalytics(siteUrl, accessToken, {
					startDate: start,
					endDate: end,
					dimensions: ["page"],
					rowLimit: 25000,
				}),
			]);

			let lastSubmittedSitemap: {
				path: string;
				lastSubmitted: string | null;
			} | null = null;
			if (sitemapsRes.status === "fulfilled") {
				const list = sitemapsRes.value?.sitemap ?? [];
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

			return {
				verified: siteRes.status === "fulfilled" && siteRes.value,
				propertyUrl: siteUrl,
				lastSubmittedSitemap,
				indexedPageCount:
					analyticsRes.status === "fulfilled"
						? (analyticsRes.value?.rows?.length ?? 0)
						: null,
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
