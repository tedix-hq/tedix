import { isPlatformPrincipal } from "@tedix/auth/types";
import { deleteApp } from "@tedix/db/queries/app-records";
import { listAppSlugCandidates } from "@tedix/db/queries/app-reference-maintenance";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import {
	getCmsSiteByIdForOrganization,
	listCmsSitesByOrganization,
	moveCmsSiteToOrganization,
	setCmsSiteAuthoringApp,
} from "@tedix/db/queries/cms-sites/records";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getOrganizationFeatures } from "@tedix/db/queries/organizations/features";
import { DEFAULT_ORGANIZATION_FEATURES_BY_PLAN } from "@tedix/db/schema/organizations";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import {
	authedSitesOs,
	authorsAnotherCmsSite,
	createCmsAuthoringApp,
	getPlatformCmsApp,
	isCmsAuthoringProxy,
	linkCmsAuthoringGateway,
} from "./sites-shared";

/**
 * Move a CMS site from the caller's organization to another one. The site row
 * and its domain claims move in one D1 batch; the authoring app is then
 * replaced by a fresh one in the target and linked in the target's gateway. Every step reads current state first,
 * so a call that stopped halfway is finished by calling it again.
 */
export const moveCmsSiteProcedure = authedSitesOs.moveCms
	.use(withAuthorization("settings:manage", "mcp:content.admin"))
	.handler(async ({ input, context }) => {
		if (!isPlatformPrincipal(context))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Platform administrator required to move a CMS site",
			);
		const { db } = context;
		const sourceId = requireOrgId(context);
		const targetId = input.targetOrganizationId;
		if (targetId === sourceId)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The site already belongs to this organization",
			);
		const target = await getOrganizationById(db, targetId);
		if (
			!target ||
			(target.metadata as Record<string, unknown> | null)?.retiredAt
		)
			throw createError(ErrorCodes.NOT_FOUND, "Target organization not found");

		const owned = await getCmsSiteByIdForOrganization(db, {
			id: input.siteId,
			organizationId: sourceId,
		});
		if (owned) {
			if (input.confirmation !== owned.slug)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Type ${owned.slug} to confirm`,
				);
			const maxCmsSites =
				(await getOrganizationFeatures(db, targetId))?.maxCmsSites ??
				target.features?.maxCmsSites ??
				DEFAULT_ORGANIZATION_FEATURES_BY_PLAN.starter.maxCmsSites ??
				1;
			if (
				(await listCmsSitesByOrganization(db, targetId)).length >= maxCmsSites
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					`Target organization reached its CMS site limit (${maxCmsSites})`,
				);
			if (
				!(await moveCmsSiteToOrganization(db, {
					id: owned.id,
					fromOrganizationId: sourceId,
					toOrganizationId: targetId,
				}))
			)
				throw createError(
					ErrorCodes.CONFLICT,
					"Only an active CMS site with no restore or deprovision in progress can move",
				);
		}
		const site = await getCmsSiteByIdForOrganization(db, {
			id: input.siteId,
			organizationId: targetId,
		});
		if (!site) throw createError(ErrorCodes.NOT_FOUND, "CMS site not found");
		if (input.confirmation !== site.slug)
			throw createError(ErrorCodes.BAD_REQUEST, `Type ${site.slug} to confirm`);

		const cmsApp = await getPlatformCmsApp(db);
		const appSlug = `cms-${site.slug}`;
		const elsewhere = (
			(await listAppSlugCandidates(db, [appSlug])).get(appSlug) ?? []
		).filter((other) => other.organizationId !== targetId);
		if (
			elsewhere.some(
				(other) =>
					other.organizationId !== sourceId || other.id !== site.authoringAppId,
			)
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"CMS authoring app slug already belongs to another resource",
			);
		// deleteApp also removes the source organization's links to it.
		for (const previous of elsewhere) await deleteApp(db, previous.id);
		let app = await getAppBySlugForOrg(db, appSlug, targetId);
		app ??= await createCmsAuthoringApp(db, {
			organizationId: targetId,
			slug: site.slug,
			name: site.name,
			cmsApp,
		});
		if (
			!app ||
			!isCmsAuthoringProxy(app, targetId, cmsApp) ||
			(await authorsAnotherCmsSite(db, app, targetId, site.slug))
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"CMS authoring app slug already belongs to another resource",
			);
		if (
			site.authoringAppId !== app.id &&
			!(await setCmsSiteAuthoringApp(db, {
				id: site.id,
				organizationId: targetId,
				authoringAppId: app.id,
			}))
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"CMS site changed during the move",
			);

		const gateway = await linkCmsAuthoringGateway(
			context,
			targetId,
			site.slug,
			app,
		);

		const actor = auditActor(context);
		for (const organizationId of [sourceId, targetId])
			await emitAuditEvent(db, {
				organizationId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action: "cms.site.moved",
				resourceType: "cms_site",
				resourceId: site.id,
				metadata: {
					slug: site.slug,
					fromOrganizationId: sourceId,
					toOrganizationId: targetId,
				},
			});
		return {
			siteId: site.id,
			slug: site.slug,
			organizationId: targetId,
			authoringAppId: app.id,
			gatewayLinked: gateway !== null,
		};
	});
