import { isPlatformPrincipal } from "@tedix/auth/types";
import { getLatestSiteReconciliation } from "@tedix/db/queries/site-reconciliation";
import { inspectCmsMediaResource } from "../../services/cms-media-resources";
import { checkCmsTemplateUpstream } from "../../services/cms-template-upstream";
import { reconcileOrganizationSites } from "../../services/site-reconciliation";
import { checkSiteVersions } from "../../services/site-versions";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { authedSitesOs } from "./sites-shared";

export const getSiteReconciliationProcedure = authedSitesOs.getReconciliation
	.use(withAuthorization("apps:read", "mcp:content.read"))
	.handler(async ({ context }) => {
		const organizationId = requireOrgId(context);
		const latest = await getLatestSiteReconciliation(
			context.db,
			organizationId,
		);
		return latest
			? {
					runId: latest.run.id,
					source: latest.run.source,
					checkedAt: latest.run.completedAt,
					sitesChecked: latest.run.sitesChecked,
					issues: latest.findings.map((finding) => ({
						siteId: finding.siteId,
						slug: finding.siteSlug,
						type: finding.siteType,
						code: finding.code,
						severity: finding.severity,
						detail: finding.detail,
					})),
				}
			: null;
	});

export const runSiteReconciliationProcedure = authedSitesOs.runReconciliation
	.use(withAuthorization("settings:manage", "mcp:content.admin"))
	.handler(async ({ input, context }) => {
		if (
			(input.checkVersions || input.checkUpstreamTemplates) &&
			!isPlatformPrincipal(context)
		)
			throw createError(ErrorCodes.FORBIDDEN, "Platform admin access required");
		const result = await reconcileOrganizationSites({
			db: context.db,
			organizationId: requireOrgId(context),
			source: "manual",
			inspectCmsMedia: async (slug) =>
				(await inspectCmsMediaResource(context.env, slug)).state,
		});
		if (!result)
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		return {
			...result,
			source: "manual" as const,
			...(input.checkVersions
				? {
						versionReports: await checkSiteVersions({
							db: context.db,
							env: context.env,
							organizationId: requireOrgId(context),
						}),
					}
				: {}),
			...(input.checkUpstreamTemplates
				? {
						templateUpstreamReports: await checkCmsTemplateUpstream({
							db: context.db,
							env: context.env,
							organizationId: requireOrgId(context),
						}),
					}
				: {}),
		};
	});
