import { implement } from "@orpc/server";
import { sitesContract } from "@tedix/api-contract/contracts/sites";
import { buildTedixMcpResourceUri } from "@tedix/auth/aih-audiences";
import { createApp, getAppMetadataJson } from "@tedix/db/queries/app-records";
import { upsertCmsGatewayMember } from "@tedix/db/queries/app-gateway-membership";
import {
	aggregateAppEntryMatches,
	aggregateAppLink,
	getAggregateAppLinkTargets,
} from "@tedix/db/queries/aggregate-app-links";
import { getAppBySlug } from "@tedix/db/queries/apps";
import {
	getCmsSiteByAuthoringApp,
	getCmsSiteByIdForOrganization,
} from "@tedix/db/queries/cms-sites/records";
import { getDocsSiteById } from "@tedix/db/queries/docs-sites/sites";
import { getOrganizationAggregatorGateways } from "@tedix/db/queries/member-memberships";
import { purgeMcpAggregateCache } from "../../lib/mcp-cache-invalidation";
import { purgeMcpDiscoveryCache } from "./app-discovery-cache";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import type { AppMetadata } from "@tedix/db/schema/apps";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

export const sitesOs = implement(sitesContract).$context<BaseContext>();
export const authedSitesOs = sitesOs.use(withAuth);
export function aggregateEntries(app: { metadata: unknown }) {
	const entries = getAppMetadataJson(app as never)?.mcpConfig?.aggregateApps;
	return Array.isArray(entries)
		? (entries as Array<{
				slug: string;
				appId?: string;
				[key: string]: unknown;
			}>)
		: [];
}

/** The platform CMS app that every authoring proxy links to by id. */
export async function getPlatformCmsApp(db: BaseContext["db"]) {
	const [cmsApp] = await getAggregateAppLinkTargets(db, {
		ids: [],
		slugs: ["cms"],
	});
	return cmsApp ?? null;
}

/** The app's owner, access settings and source must all match: a same-name app is not reusable by itself. */
export function isCmsAuthoringProxy(
	app: NonNullable<Awaited<ReturnType<typeof getAppBySlug>>>,
	organizationId: string,
	cmsApp: { id: string; slug: string } | null | undefined,
): boolean {
	const config = getAppMetadataJson(app)?.mcpConfig;
	const entry: unknown = Array.isArray(config?.aggregateApps)
		? config.aggregateApps[0]
		: undefined;
	return (
		app.organizationId === organizationId &&
		app.visibility === "private" &&
		config?.authMode === "authenticated" &&
		config.codeMode === true &&
		config.expectedAudience === buildTedixMcpResourceUri(app.slug) &&
		Array.isArray(config.aggregateApps) &&
		config.aggregateApps.length === 1 &&
		aggregateAppEntryMatches(
			entry,
			cmsApp ? aggregateAppLink(cmsApp) : { appId: null, slug: "cms" },
		) &&
		Object.keys(entry ?? {}).every((key) => key === "slug" || key === "appId")
	);
}

/** An authoring app serves one site: true when it already serves a different one. */
export async function authorsAnotherCmsSite(
	db: BaseContext["db"],
	app: { id: string },
	organizationId: string,
	slug: string,
): Promise<boolean> {
	const site = await getCmsSiteByAuthoringApp(db, {
		authoringAppId: app.id,
		organizationId,
	});
	return !!site && site.slug !== slug;
}

/** The private proxy app that exposes one CMS site's authoring tools. */
export async function createCmsAuthoringApp(
	db: BaseContext["db"],
	input: {
		organizationId: string;
		slug: string;
		name: string;
		cmsApp: { id: string; slug: string } | null | undefined;
	},
) {
	const appSlug = `cms-${input.slug}`;
	return (
		(await createApp(db, {
			organizationId: input.organizationId,
			slug: appSlug,
			name: `${input.name} CMS authoring`,
			description: `Authoring tools for ${input.name}`,
			visibility: "private",
			discoveryStatus: "pending",
			metadata: {
				mcpConfig: {
					authMode: "authenticated",
					codeMode: true,
					expectedAudience: buildTedixMcpResourceUri(appSlug),
					aggregateApps: [
						input.cmsApp ? aggregateAppLink(input.cmsApp) : { slug: "cms" },
					],
				},
			} as AppMetadata,
		})) ?? null
	);
}

/** Mount a site's authoring app in the organization gateway under its own prefix. */
export async function linkCmsAuthoringGateway(
	context: BaseContext,
	organizationId: string,
	siteSlug: string,
	app: { id: string; slug: string },
) {
	const gatewaySlug = (
		await getOrganizationAggregatorGateways(context.db, [organizationId])
	).get(organizationId)?.slug;
	const found = gatewaySlug
		? await getAppBySlug(context.db, gatewaySlug)
		: null;
	let gateway = null;
	if (found?.organizationId === organizationId) {
		const [updated] = await upsertCmsGatewayMember(
			context.db,
			organizationId,
			found.id,
			{
				...aggregateAppLink(app),
				prefix: `cms_${siteSlug.replaceAll("-", "_")}`,
			},
		);
		if (updated) {
			gateway = found;
			await purgeMcpDiscoveryCache(context.env, gateway.id, [gateway]);
		}
	}
	await purgeMcpAggregateCache(context.env, "cms-authoring-gateway-linked");
	return gateway;
}

export async function requireCmsSite(context: BaseContext, siteId: string) {
	const site = await getCmsSiteByIdForOrganization(context.db, {
		id: siteId,
		organizationId: requireOrgId(context),
	});
	if (!site) throw createError(ErrorCodes.NOT_FOUND, "CMS site not found");
	return site;
}

export async function requireOwnedSite(context: BaseContext, siteId: string) {
	const organizationId = requireOrgId(context);
	const organization = await getOrganizationById(context.db, organizationId);
	if (!organization)
		throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
	const cms = await getCmsSiteByIdForOrganization(context.db, {
		id: siteId,
		organizationId,
	});
	if (cms) return { type: "cms" as const, site: cms, organization };
	const docs = await getDocsSiteById(context.db, siteId);
	if (docs?.orgSlug === organization.slug)
		return { type: "docs" as const, site: docs, organization };
	throw createError(ErrorCodes.NOT_FOUND, "Site not found");
}
