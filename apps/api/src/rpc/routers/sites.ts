import { auditActor, emitAuditEvent } from "../audit-helpers";
import { loadUserTenantEditorialIdentity } from "@tedix/auth/descope";
import { isUserToken } from "@tedix/auth/jwt";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { siteVersionAlerts } from "../../services/site-versions";
import {
	getCmsSiteById,
	listCmsSitesByOrganization,
} from "@tedix/db/queries/cms-sites/records";
import { listDocsSites } from "@tedix/db/queries/docs-sites/sites";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getOrganizationFeatures } from "@tedix/db/queries/organizations/features";
import { getTenantBundleSummary } from "@tedix/db/queries/tenant-bundles";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain as platformDomainOf } from "@tedix/worker-kit/platform-hosts";
import { requireOrgId } from "../org-scope";
import {
	type BaseContext,
	createError,
	ErrorCodes,
	skipOutputValidation,
} from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import {
	createCmsSiteProcedure,
	registerCmsSiteProcedure,
	repairCmsMediaProcedure,
	setLifecycleProcedure,
	STARTER_CMS_SITE_QUOTA,
} from "./sites-lifecycle";
import {
	getSiteReconciliationProcedure,
	runSiteReconciliationProcedure,
} from "./sites-reconciliation";
import { authedSitesOs, sitesOs } from "./sites-shared";
import { moveCmsSiteProcedure } from "./sites-move";
import { verifyCmsDomainProcedure } from "./sites-domain-verification";
import {
	updateCmsDomainProcedure,
	beginCmsDomainProcedure,
	getCmsDomainProcedure,
	removeCmsDomainProcedure,
} from "./sites-domains";
import {
	getRecoveryManifestProcedure,
	startCmsRecoveryCaptureProcedure,
	getCmsRecoveryCaptureProcedure,
	purgeCmsRecoveryCaptureProcedure,
	startCmsSiteRestoreProcedure,
	getCmsSiteRestoreProcedure,
} from "./sites-recovery";
import {
	getDeprovisionPlanProcedure,
	deprovisionSiteProcedure,
	getDeprovisionStatusProcedure,
	readCmsContentRowsProcedure,
	recoverDeletedCmsDataProcedure,
} from "./sites-deprovision";

/** The admin always lives on the platform host, which runs the sign-in. */
function cmsEditorUrl(slug: string, platformDomain: string): string | null {
	const origin = buildSurfaceUrl("cms", slug, { platformDomain });
	return origin ? new URL("/_emdash/admin", origin).toString() : null;
}

function docsCustomDomain(canonicalUrl: string): string | null {
	const hostname = URL.parse(canonicalUrl)?.hostname;
	return hostname?.endsWith(".tedix.dev") ? null : (hostname ?? null);
}

export const listSitesProcedure = authedSitesOs.list
	.use(withAuthorization("apps:read", "mcp:content.read"))
	.handler(async ({ context }) => {
		const organizationId = requireOrgId(context);
		const organization = await getOrganizationById(context.db, organizationId);
		if (!organization)
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		const [cms, docs, features] = await Promise.all([
			listCmsSitesByOrganization(context.db, organizationId),
			listDocsSites(context.db, organization.slug),
			getOrganizationFeatures(context.db, organizationId),
		]);
		const platformDomain = platformDomainOf(context.env);
		const cmsWithBundles = await Promise.all(
			cms.map(async (site) => ({
				site,
				bundle: await getTenantBundleSummary(context.db, site.slug),
			})),
		);
		return {
			versionAlerts: await siteVersionAlerts(
				context.db,
				organizationId,
				isPlatformPrincipal(context),
			),
			cmsCustomDomainsEnabled:
				features?.customDomain ?? organization.features?.customDomain ?? false,
			cmsSiteQuota: {
				used: cms.length,
				limit:
					features?.maxCmsSites ??
					organization.features?.maxCmsSites ??
					STARTER_CMS_SITE_QUOTA,
			},
			sites: [
				...cmsWithBundles.map(({ site, bundle }) => ({
					id: site.id,
					type: "cms" as const,
					slug: site.slug,
					name: site.name,
					description: site.description,
					status: site.status,
					url: site.canonicalUrl,
					editorUrl: cmsEditorUrl(site.slug, platformDomain),
					accessMode: null,
					customDomain: site.customDomain,
					changedAt: bundle.lastDeployedAt ?? site.updatedAt,
					activeRevisionId:
						bundle.activeVersion === null ? null : String(bundle.activeVersion),
					mcpAppId: site.mcpAppId,
					authoringAppId: site.authoringAppId,
				})),
				...docs.map((site) => ({
					id: site.id,
					type: "docs" as const,
					slug: site.slug,
					name: site.title,
					description: site.description || null,
					status: site.status,
					url: site.canonicalUrl,
					editorUrl: null,
					accessMode: site.accessMode,
					customDomain: docsCustomDomain(site.canonicalUrl),
					changedAt: site.updatedAt,
					activeRevisionId: site.activeBuildId,
					mcpAppId: null,
					authoringAppId: null,
				})),
			].sort((a, b) => a.name.localeCompare(b.name)),
		};
	});

/** Bind the authenticated editor to the exact site's live editorial tenant; OS membership is independent. */
async function requireCmsEditorAccess(context: BaseContext, siteId: string) {
	if (
		context.authType !== "user" ||
		!context.user ||
		!isUserToken(context.user)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A signed-in CMS editor session is required",
		);
	const subject = context.descopeUserId ?? context.user.sub;
	if (!subject)
		throw createError(ErrorCodes.FORBIDDEN, "Editor identity is missing");
	const site = await getCmsSiteById(context.db, siteId);
	if (!site || site.status !== "active")
		throw createError(ErrorCodes.NOT_FOUND, "CMS site unavailable");
	const owner = await getOrganizationById(context.db, site.organizationId);
	if (!owner || (owner.metadata as Record<string, unknown> | null)?.retiredAt)
		throw createError(ErrorCodes.NOT_FOUND, "CMS site unavailable");
	const configured = site.config?.blog?.authDescopeTenantId;
	const tenantId =
		typeof configured === "string" && configured
			? configured
			: owner.descopeTenantId;
	const editorial = tenantId
		? await loadUserTenantEditorialIdentity(context.env, subject, tenantId)
		: null;
	if (
		!editorial ||
		!editorial.roles.some((role) =>
			[
				"platform-admin",
				"owner",
				"admin",
				"Org Admin",
				"editor",
				"Content Manager",
				"member",
				"Member",
			].includes(role),
		)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Current CMS editorial membership is required",
		);
	return site;
}

export const proposeCmsEditorDraftProcedure =
	authedSitesOs.proposeCmsEditorDraft
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"Fresh CMS editorial tenant membership authorizes this user for the exact site independently of OS membership",
				},
				"mcp:content.write",
			),
		)
		.handler(async ({ input, context }) => {
			const site = await requireCmsEditorAccess(context, input.siteId);
			const { proposeCmsEditorDraft } =
				await import("../../services/cms-editor-proposals");
			const proposal = await proposeCmsEditorDraft(
				context.env,
				site.organizationId,
				input,
				context.descopeUserId ?? context.user?.sub,
			);
			const actor = auditActor(context);
			await emitAuditEvent(context.db, {
				organizationId: site.organizationId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action: "cms.editor.proposed",
				resourceType: "cms_site",
				resourceId: site.id,
				metadata: {
					action: input.action,
					collection: input.draft.collection,
					entryId: input.draft.entryId,
					locale: input.draft.locale,
					invocationId: input.draft.invocationId,
				},
			});
			return proposal;
		});

export const sitesContractRouter = sitesOs.router({
	proposeCmsEditorDraft: proposeCmsEditorDraftProcedure,
	createCms: createCmsSiteProcedure,
	registerCms: registerCmsSiteProcedure,
	moveCms: moveCmsSiteProcedure,
	updateCmsDomain: updateCmsDomainProcedure,
	beginCmsDomain: beginCmsDomainProcedure,
	getCmsDomain: getCmsDomainProcedure,
	verifyCmsDomain: verifyCmsDomainProcedure,
	removeCmsDomain: removeCmsDomainProcedure,
	list: skipOutputValidation(listSitesProcedure),
	getRecoveryManifest: getRecoveryManifestProcedure,
	startCmsRecoveryCapture: startCmsRecoveryCaptureProcedure,
	getCmsRecoveryCapture: getCmsRecoveryCaptureProcedure,
	purgeCmsRecoveryCapture: purgeCmsRecoveryCaptureProcedure,
	startCmsSiteRestore: startCmsSiteRestoreProcedure,
	getCmsSiteRestore: getCmsSiteRestoreProcedure,
	setLifecycle: setLifecycleProcedure,
	getReconciliation: getSiteReconciliationProcedure,
	runReconciliation: runSiteReconciliationProcedure,
	repairCmsMedia: repairCmsMediaProcedure,
	getDeprovisionPlan: getDeprovisionPlanProcedure,
	deprovision: deprovisionSiteProcedure,
	getDeprovisionStatus: getDeprovisionStatusProcedure,
	recoverDeletedCmsData: recoverDeletedCmsDataProcedure,
	readCmsContentRows: readCmsContentRowsProcedure,
});
