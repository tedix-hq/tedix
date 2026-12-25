import { implement } from "@orpc/server";
import { appsContract } from "@tedix/api-contract/contracts/apps";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getAppMetadataJson, updateApp } from "@tedix/db/queries/app-records";
import { isAppSlugTaken } from "@tedix/db/queries/app-reference-maintenance";
import { getAppBySlugForOrg, getAppByUniqueSlug } from "@tedix/db/queries/apps";
import { scrapeBrandingFromUrl } from "../../integrations/browser-run/branding";
import { invalidateKernelContextCache } from "../../kernel/context-cache";
import { requireAppForOrg } from "../app-scope";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { toAppDto } from "./app-dto";
import { normalizeAppMetadata } from "./app-metadata";

const authedAppsOs = implement(appsContract)
	.$context<BaseContext>()
	.use(withAuth);

export const getAppBySlugProcedure = authedAppsOs.getBySlug
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { slug } = input;

		// Platform-admin principals can read apps in any org (offboarding scripts).
		const app = isPlatformPrincipal(context)
			? await getAppByUniqueSlug(db, slug)
			: await getAppBySlugForOrg(db, slug, requireOrgId(context));

		if (!app) {
			throw createError(ErrorCodes.NOT_FOUND, "App not found");
		}

		const metadata = normalizeAppMetadata(getAppMetadataJson(app));

		return {
			id: app.id,
			organizationId: app.organizationId,
			name: app.name,
			slug: app.slug,
			description: app.description,
			primaryDomain: app.primaryDomain,
			logoUrl: app.logoUrl,
			visibility: app.visibility,
			discoveryStatus: app.discoveryStatus,
			customMcpDomain: app.customMcpDomain,
			openaiChallengeToken: app.openaiChallengeToken,
			openaiAppId: app.openaiAppId,
			appStoreStatus: app.appStoreStatus,
			metadata: metadata ?? null,
			extractedAt: app.extractedAt,
			aiSearchSyncedAt: app.aiSearchSyncedAt,
			createdAt: app.createdAt,
			activeConfigVersionId: app.activeConfigVersionId ?? null,
			latestConfigVersion: app.latestConfigVersion ?? null,
			updatedAt: app.updatedAt,
		};
	});

export const isSlugAvailableProcedure = authedAppsOs.isSlugAvailable
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { slug } = input;

		return {
			available: !(await isAppSlugTaken(db, slug)),
		};
	});

/**
 * Refresh app branding by scraping homepage
 */
export const refreshBrandingProcedure = authedAppsOs.refreshBranding
	.use(AUTHZ.appsWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId, url } = input;

		const orgId = requireOrgId(context);
		const app = await requireAppForOrg(db, orgId, appId);

		const target = url || app.primaryDomain;
		if (!target) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"App has no primary domain and no URL was provided",
			);
		}

		const scrape = await scrapeBrandingFromUrl(
			{ url: target },
			context.env.BROWSER,
		);

		if (!scrape.success) {
			throw createError(
				ErrorCodes.BAD_GATEWAY,
				"Could not read branding from the homepage.",
			);
		}

		const brandingExtractedAt = new Date().toISOString();
		const existingMetadata = getAppMetadataJson(app) || {};
		const updatedMetadata = {
			...existingMetadata,
			branding: scrape.branding,
			brandingExtractedAt,
		};

		const updatedApp = await updateApp(db, appId, {
			metadata: updatedMetadata,
			logoUrl:
				scrape.branding?.logo || scrape.branding?.images?.logo || app.logoUrl,
		});

		if (!updatedApp) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to update app branding",
			);
		}

		const appMetadata = getAppMetadataJson(updatedApp);

		invalidateKernelContextCache(
			context,
			updatedApp.organizationId,
			"app.updated",
		);
		return {
			success: true as const,
			app: toAppDto(updatedApp, { metadata: appMetadata ?? null }),
			branding: appMetadata?.branding ?? null,
			brandingExtractedAt: appMetadata?.brandingExtractedAt ?? null,
		};
	});
