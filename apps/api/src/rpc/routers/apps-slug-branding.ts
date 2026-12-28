import { implement } from "@orpc/server";
import { appsContract } from "@tedix/api-contract/contracts/apps";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { isAppSlugTaken } from "@tedix/db/queries/app-reference-maintenance";
import { getAppBySlugForOrg, getAppByUniqueSlug } from "@tedix/db/queries/apps";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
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
			latestConfigVersion: app.latestConfigVersion,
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
