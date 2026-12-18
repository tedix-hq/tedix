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
	formatSitemap,
	inspectUrl,
	putSitemap,
} from "./seo-search-console-queries";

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

			const result = await fetchSearchAnalytics(siteUrl, accessToken, {
				startDate: input.startDate,
				endDate: input.endDate,
				dimensions: input.dimensions ?? [],
				rowLimit: input.rowLimit ?? 1000,
				startRow: input.startRow ?? 0,
			});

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

			return inspectUrl(siteUrl, accessToken, input.urlInspect);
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

			const result = await fetchSitemaps(siteUrl, accessToken);
			const sitemaps = result?.sitemap?.map(formatSitemap) ?? [];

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

			await putSitemap(siteUrl, accessToken, sitemapUrl);

			return { success: true as const, siteUrl, sitemapUrl };
		},
	);
