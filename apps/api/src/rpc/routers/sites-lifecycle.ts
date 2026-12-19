import { isPlatformPrincipal } from "@tedix/auth/types";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import {
	aggregateAppEntryMatches,
	aggregateAppLink,
} from "@tedix/db/queries/aggregate-app-links";
import { getAppBySlug, getAppsByOrganization } from "@tedix/db/queries/apps";
import {
	activateCmsSiteAfterMedia,
	getCmsSiteByHostname,
	getCmsSiteBySlug,
	listCmsSitesByOrganization,
	pauseCmsSiteUnlessRestoring,
	registerCmsSiteIfAbsent,
	registerCmsSiteWithinQuota,
	restoreCmsSiteUnlessDeprovisioning,
} from "@tedix/db/queries/cms-sites/records";
import { setDocsSiteStatus } from "@tedix/db/queries/docs-sites/sites";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getOrganizationFeatures } from "@tedix/db/queries/organizations/features";
import { getTenantBundleSummary } from "@tedix/db/queries/tenant-bundles";
import { DEFAULT_ORGANIZATION_FEATURES_BY_PLAN } from "@tedix/db/schema/organizations";
import { isPlatformHostname } from "../../services/cms-custom-hostnames";
import {
	type CmsMediaRepairIntent,
	repairCmsMediaResource,
} from "../../services/cms-media-resources";
import { controlCmsPublishedFallback } from "../../services/cms-published-fallback";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import {
	aggregateEntries,
	authedSitesOs,
	createCmsAuthoringApp,
	getPlatformCmsApp,
	isCmsAuthoringProxy,
	linkCmsAuthoringGateway,
	requireOwnedSite,
} from "./sites-shared";

export const STARTER_CMS_SITE_QUOTA =
	DEFAULT_ORGANIZATION_FEATURES_BY_PLAN.starter.maxCmsSites ?? 1;

async function ensureCmsMedia(
	env: BaseContext["env"],
	site: { id: string; slug: string },
	intent: CmsMediaRepairIntent,
) {
	try {
		return await repairCmsMediaResource(env, site.slug, intent, site.id);
	} catch (error) {
		console.error(
			"cms_media_provisioning_failed",
			{ siteId: site.id, intent },
			error,
		);
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"CMS media provisioning failed; try again",
			error,
		);
	}
}

async function auditCmsSiteInsertion(
	context: BaseContext,
	site: { id: string; organizationId: string; slug: string },
	action: "cms.site.created" | "cms.site.registered",
) {
	const actor = auditActor(context);
	await emitAuditEvent(context.db, {
		organizationId: site.organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action,
		resourceType: "cms_site",
		resourceId: site.id,
		metadata: { slug: site.slug },
	});
}

/** Media creation starts only after the exact non-serving site is registered. */
async function provisionAndActivateCmsSite(
	context: BaseContext,
	site: NonNullable<Awaited<ReturnType<typeof getCmsSiteBySlug>>>,
) {
	await ensureCmsMedia(context.env, site, "create");
	const active = await activateCmsSiteAfterMedia(context.db, {
		siteId: site.id,
		slug: site.slug,
	});
	if (!active)
		throw createError(
			ErrorCodes.CONFLICT,
			"CMS site activation was denied by deprovision or restore state",
		);
	return active;
}

const CMS_FIRST_THEME_DEPLOY_STEP =
	"Call theme_deploy on this site's CMS connection without arguments to build its starter template, poll theme_deploy_status until it succeeds, then run get_human_auth_activation and set_human_auth_activation. Content tools such as get_site_overview work after that.";

export const createCmsSiteProcedure = authedSitesOs.createCms
	.use(withAuthorization("settings:manage", "mcp:content.admin"))
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const organization = await getOrganizationById(context.db, organizationId);
		if (!organization)
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		const appSlug = `cms-${input.slug}`;
		const url = `https://${input.slug}.cms.tedix.dev`;
		const existing = await getCmsSiteBySlug(context.db, input.slug);
		if (
			existing &&
			(existing.organizationId !== organizationId ||
				existing.name !== input.name ||
				existing.templateSlug !== input.templateSlug ||
				!existing.authoringAppId)
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"CMS site slug already belongs to a different site configuration",
			);
		// Only read when no existing site is reused; every plan has a finite quota.
		let maxCmsSites = 0;
		if (!existing) {
			const features = await getOrganizationFeatures(
				context.db,
				organizationId,
			);
			maxCmsSites =
				features?.maxCmsSites ??
				organization.features?.maxCmsSites ??
				STARTER_CMS_SITE_QUOTA;
			if (!Number.isSafeInteger(maxCmsSites) || maxCmsSites < 0)
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					"Invalid CMS site quota",
				);
			if (
				(await listCmsSitesByOrganization(context.db, organizationId)).length >=
				maxCmsSites
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					`CMS site limit reached (${maxCmsSites}). Deprovision a site or change the plan to create another.`,
				);
		}
		let authoringApp = await getAppBySlug(context.db, appSlug);
		// The authoring proxy links the platform CMS app by its stable id.
		const cmsApp = await getPlatformCmsApp(context.db);
		if (existing && !authoringApp)
			throw createError(
				ErrorCodes.CONFLICT,
				"CMS site authoring app is missing; use recovery operations",
			);
		if (!authoringApp) {
			try {
				authoringApp = await createCmsAuthoringApp(context.db, {
					organizationId,
					slug: input.slug,
					name: input.name,
					cmsApp,
				});
			} catch (error) {
				// A concurrent request may have won the global app-slug constraint.
				authoringApp = await getAppBySlug(context.db, appSlug);
				if (!authoringApp) throw error;
			}
		}
		if (
			!authoringApp ||
			!isCmsAuthoringProxy(authoringApp, organizationId, input.slug, cmsApp)
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"CMS authoring app slug already belongs to another resource",
			);

		if (existing && existing.authoringAppId !== authoringApp.id)
			throw createError(
				ErrorCodes.CONFLICT,
				"CMS site slug already belongs to a different site configuration",
			);
		// The D1 insert reserves quota and a unique slug before any provider write.
		// A losing concurrent create can only reuse the winning row after exact
		// organization, authoring app, and configuration checks below.
		const inserted = existing
			? null
			: await registerCmsSiteWithinQuota(
					context.db,
					{
						id: crypto.randomUUID(),
						organizationId,
						slug: input.slug,
						name: input.name,
						status: "provisioning",
						authoringAppId: authoringApp.id,
						templateSlug: input.templateSlug,
						customDomain: null,
						canonicalUrl: url,
						config: { blog: { defaultLocale: "en" } },
					},
					maxCmsSites,
				);
		let site =
			existing ?? inserted ?? (await getCmsSiteBySlug(context.db, input.slug));
		if (!site)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"CMS site limit reached while creating the site. Deprovision a site or change the plan to create another.",
			);
		if (
			site.organizationId !== organizationId ||
			site.name !== input.name ||
			site.templateSlug !== input.templateSlug ||
			site.authoringAppId !== authoringApp.id
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"CMS site slug already belongs to a different site configuration",
			);
		if (inserted)
			await auditCmsSiteInsertion(context, inserted, "cms.site.created");
		if (site.status === "provisioning")
			site = await provisionAndActivateCmsSite(context, site);
		else if (site.status === "active")
			await ensureCmsMedia(context.env, site, "repair");
		await linkCmsAuthoringGateway(
			context,
			organizationId,
			site.slug,
			authoringApp,
		);
		const bundle = await getTenantBundleSummary(context.db, site.slug);
		// Content tools are served by the site's theme bundle, so a new site
		// cannot be authored until its first theme deploy.
		const deployed = site.status === "active" && bundle.activeVersion !== null;
		return {
			siteId: site.id,
			slug: site.slug,
			url: site.canonicalUrl,
			readyForAuthoring: deployed,
			published: deployed,
			nextStep:
				site.status === "active" && !deployed
					? CMS_FIRST_THEME_DEPLOY_STEP
					: null,
		};
	});

export const registerCmsSiteProcedure = authedSitesOs.registerCms
	.use(withAuthorization("settings:manage", "mcp:content.admin"))
	.handler(async ({ input, context }) => {
		if (!isPlatformPrincipal(context))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Platform administrator required to register provisioned CMS resources",
			);
		const organizationId = requireOrgId(context);
		const organization = await getOrganizationById(context.db, organizationId);
		if (!organization)
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		const apps = await getAppsByOrganization(context.db, organizationId);
		const authoringApp = apps.find((app) => app.id === input.authoringAppId);
		const cmsApp = await getPlatformCmsApp(context.db);
		const config = authoringApp
			? getAppMetadataJson(authoringApp as never)?.mcpConfig
			: null;
		if (
			!config ||
			config.connectionLabel !== input.slug ||
			!authoringApp ||
			!aggregateEntries(authoringApp).some((entry) =>
				aggregateAppEntryMatches(
					entry,
					cmsApp ? aggregateAppLink(cmsApp) : { appId: null, slug: "cms" },
				),
			)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Authoring app must belong to this organization and target this CMS site",
			);
		if (input.customDomain && !isPlatformHostname(input.customDomain))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Customer domains need a domain claim: use beginCmsDomain and verifyCmsDomain",
			);
		const existing = await getCmsSiteBySlug(context.db, input.slug);
		const hostnameSite = input.customDomain
			? await getCmsSiteByHostname(context.db, input.customDomain)
			: null;
		if (hostnameSite && hostnameSite.id !== existing?.id)
			throw createError(
				ErrorCodes.CONFLICT,
				"CMS hostname already belongs to a site",
			);
		const canonicalUrl = `https://${input.customDomain ?? `${input.slug}.cms.tedix.dev`}`;
		const inserted = existing
			? null
			: await registerCmsSiteIfAbsent(context.db, {
					id: crypto.randomUUID(),
					organizationId,
					slug: input.slug,
					name: input.name,
					status: "provisioning",
					authoringAppId: input.authoringAppId,
					templateSlug: input.templateSlug,
					customDomain: input.customDomain ?? null,
					canonicalUrl,
					config: { blog: { defaultLocale: "en" } },
				});
		let site =
			existing ?? inserted ?? (await getCmsSiteBySlug(context.db, input.slug));
		if (
			!site ||
			site.organizationId !== organizationId ||
			site.authoringAppId !== input.authoringAppId ||
			site.name !== input.name ||
			site.templateSlug !== input.templateSlug ||
			site.customDomain !== (input.customDomain ?? null) ||
			site.canonicalUrl !== canonicalUrl ||
			site.status === "paused"
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"CMS site slug already belongs to a different site configuration",
			);
		if (inserted)
			await auditCmsSiteInsertion(context, inserted, "cms.site.registered");
		if (site.status === "provisioning")
			site = await provisionAndActivateCmsSite(context, site);
		return { siteId: site.id, slug: site.slug, url: site.canonicalUrl };
	});

export const setLifecycleProcedure = authedSitesOs.setLifecycle
	.use(withAuthorization("settings:manage", "mcp:content.admin"))
	.handler(async ({ input, context }) => {
		const owned = await requireOwnedSite(context, input.siteId);
		if (input.confirmation !== owned.site.slug)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Type ${owned.site.slug} to confirm`,
			);
		const status =
			input.action === "archive" ? ("paused" as const) : ("active" as const);
		if (owned.type === "cms") {
			if (status === "active") {
				const generation = await controlCmsPublishedFallback(
					context.env,
					owned.site.slug,
					"ticket",
					"lifecycle",
				);
				const restored = await restoreCmsSiteUnlessDeprovisioning(context.db, {
					id: owned.site.id,
					organizationId: owned.organization.id,
					authoringAppId: owned.site.authoringAppId,
				});
				if (!restored)
					throw createError(
						ErrorCodes.CONFLICT,
						"CMS site is being deprovisioned or changed concurrently",
					);
				if (generation)
					await controlCmsPublishedFallback(
						context.env,
						owned.site.slug,
						"unblock",
						"lifecycle",
						generation,
					);
			} else {
				await controlCmsPublishedFallback(
					context.env,
					owned.site.slug,
					"block",
					"lifecycle",
				);
				const paused = await pauseCmsSiteUnlessRestoring(context.db, {
					id: owned.site.id,
					organizationId: owned.organization.id,
					authoringAppId: owned.site.authoringAppId,
				});
				if (!paused)
					throw createError(
						ErrorCodes.CONFLICT,
						"CMS site is being restored, deprovisioned, or changed concurrently",
					);
				// Retire any render admitted between the first block and the pause.
				await controlCmsPublishedFallback(
					context.env,
					owned.site.slug,
					"block",
					"lifecycle",
				);
			}
		} else {
			const updated = await setDocsSiteStatus(context.db, {
				id: owned.site.id,
				orgSlug: owned.organization.slug,
				status,
			});
			if (!updated)
				throw createError(
					ErrorCodes.CONFLICT,
					"Site lifecycle changed concurrently",
				);
		}
		const { actorId, actorType } = auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId: owned.organization.id,
			actorId,
			actorType,
			action: input.action === "archive" ? "site.archived" : "site.restored",
			resourceType: owned.type === "cms" ? "cms_site" : "docs_site",
			resourceId: owned.site.id,
			metadata: { slug: owned.site.slug },
		});
		return {
			siteId: owned.site.id,
			slug: owned.site.slug,
			type: owned.type,
			status,
		};
	});

export const repairCmsMediaProcedure = authedSitesOs.repairCmsMedia
	.use(withAuthorization("settings:manage", "mcp:content.admin"))
	.handler(async ({ input, context }) => {
		if (!isPlatformPrincipal(context))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Platform administrator required to provision CMS infrastructure",
			);
		const site = await getCmsSiteBySlug(context.db, input.slug);
		if (!site) throw createError(ErrorCodes.NOT_FOUND, "CMS site not found");
		const result = await ensureCmsMedia(context.env, site, "repair");
		return {
			siteId: site.id,
			slug: site.slug,
			...result,
			state: "ready" as const,
		};
	});
