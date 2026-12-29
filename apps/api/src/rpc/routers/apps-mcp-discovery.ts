import { implement } from "@orpc/server";
import { appsContract } from "@tedix/api-contract/contracts/apps";
import { isPlatformPrincipal } from "@tedix/auth/types";
import {
	getAppByDomain,
	getAppByIdForOrganization,
	getAppByIdWithToolsForOrganization,
	getAppByUniqueSlugWithTools,
	getAppMetadataJson,
	getAppPolicyMountMetadataForOrganization,
	getAppsBySlugsWithTools,
} from "@tedix/db/queries/app-records";
import { getInheritedAppLogos } from "@tedix/db/queries/apps";
import { requireOrgId } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { base, type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import {
	openApiToolSourceAppId,
	toAppDto,
	toAppToolDto,
	toCatalogMcpSurfaceDto,
} from "./app-dto";
import { normalizeAppMetadata } from "./app-metadata";

const appsOs = implement(appsContract).$context<BaseContext>();

/**
 * MCP-compatible implementer - accepts service token OR regular auth
 * Used for endpoints called by MCP for routing/lookup:
 * - getBySlugWithTools, getByIdWithTools
 */
const mcpAppsOs = appsOs.use(withAuth).use(AUTHZ.appsRead);

const withMcpRoutingBinding = base.middleware(async ({ context, next }) => {
	if (context.serviceBindingPrincipal !== "mcp-edge") {
		throw createError(ErrorCodes.NOT_FOUND, "App not found");
	}
	return next({ context });
});

/** Global hostname lookup for the MCP edge before it knows the tenant. */
export const getByDomainProcedure = appsOs.getByDomain
	.use(withMcpRoutingBinding)
	.use(withAuth)
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		if (!isUnattributedAppDiscoveryBinding(context)) {
			throw createError(ErrorCodes.NOT_FOUND, "App not found");
		}

		const app = await getAppByDomain(context.db, input.domain);

		if (!app) {
			return { app: null };
		}

		return {
			app: {
				id: app.id,
				organizationId: app.organizationId,
				name: app.name,
				visibility: app.visibility ?? "private",
				slug: app.slug,
				domain: app.primaryDomain,
			},
		};
	});

function isUnattributedAppDiscoveryBinding(context: BaseContext): boolean {
	return (
		context.authType === "service-binding" &&
		!context.user &&
		!context.descopeUserId &&
		!context.gatewayEndUserId &&
		!context.tediId &&
		!context.externalAgentPrincipalId
	);
}

function hasUnscopedAppDiscoveryAuthority(context: BaseContext): boolean {
	return (
		isPlatformPrincipal(context) || isUnattributedAppDiscoveryBinding(context)
	);
}

/**
 * Get app with tools by slug (for MCP server tool loading)
 */
export const getBySlugWithToolsProcedure = mcpAppsOs.getBySlugWithTools.handler(
	async ({ input, context }) => {
		const { db } = context;
		const { slug, endpointPrefixes, toolIds, projection } = input;

		const hostOrganizationId = hasUnscopedAppDiscoveryAuthority(context)
			? input.hostOrganizationId
			: requireOrgId(context);
		const result =
			hostOrganizationId || projection === "contract"
				? (
						await getAppsBySlugsWithTools(db, [
							{
								slug,
								endpointPrefixes,
								toolIds,
								hostOrganizationId,
								...(projection ? { projection } : {}),
							},
						])
					)[0]
				: await getAppByUniqueSlugWithTools(db, slug, {
						endpointPrefixes,
						toolIds,
					});

		if (!result) {
			return { app: null, tools: [] };
		}

		const {
			app,
			tools,
			cmsSite,
			organizationSlug,
			catalogMcp,
			catalogResources,
			catalogResourceTemplates,
			catalogPrompts,
		} = result;
		const metadata = normalizeAppMetadata(getAppMetadataJson(app));

		return {
			app: toAppDto(app, { metadata: metadata ?? null }),
			tools: tools.map(toAppToolDto),
			cmsSite,
			organizationSlug,
			catalogMcp,
			catalogResources: catalogResources.map(toCatalogMcpSurfaceDto),
			catalogResourceTemplates: catalogResourceTemplates.map(
				toCatalogMcpSurfaceDto,
			),
			catalogPrompts: catalogPrompts.map(toCatalogMcpSurfaceDto),
		};
	},
);

/**
 * Batched `getBySlugWithTools` (for the MCP aggregate rebuild).
 *
 * Fanning out one `getBySlugWithTools` per aggregate app makes most entries
 * miss the gateway's per-entry deadline and degrades the surface, because each
 * invocation pays seconds of CPU evaluating the `worker-app` graph in a fresh
 * isolate. One batched call avoids that.
 *
 * Two-plane authz by construction (`lint:authz --strict` is shrink-only, so a new
 * single-plane procedure is a hard fail). Neither plane can break the caller
 * that motivated this endpoint: `` waves through service-binding
 * principals, and `hasRequiredScope()` short-circuits true for them too.
 */
export const getBySlugsWithToolsProcedure =
	mcpAppsOs.getBySlugsWithTools.handler(async ({ input, context }) => {
		const { db } = context;

		const requests = hasUnscopedAppDiscoveryAuthority(context)
			? input.apps
			: input.apps.map((request) => ({
					...request,
					hostOrganizationId: requireOrgId(context),
				}));
		const surfaces = await getAppsBySlugsWithTools(db, requests);

		// Positionally parallel to input.apps — an absent index is impossible, so a
		// caller can always tell "no tools" from "not resolved".
		return {
			results: input.apps.map(({ slug }, index) => {
				const result = surfaces[index];
				if (!result) return { slug, app: null, tools: [] };
				const {
					app,
					tools,
					cmsSite,
					organizationSlug,
					catalogMcp,
					catalogResources,
					catalogResourceTemplates,
					catalogPrompts,
				} = result;
				const metadata = normalizeAppMetadata(getAppMetadataJson(app));
				return {
					slug,
					app: toAppDto(app, { metadata: metadata ?? null }),
					tools: tools.map(toAppToolDto),
					cmsSite,
					organizationSlug,
					catalogMcp,
					catalogResources: catalogResources.map(toCatalogMcpSurfaceDto),
					catalogResourceTemplates: catalogResourceTemplates.map(
						toCatalogMcpSurfaceDto,
					),
					catalogPrompts: catalogPrompts.map(toCatalogMcpSurfaceDto),
				};
			}),
		};
	});

export const getPolicyMountMetadataProcedure =
	mcpAppsOs.getPolicyMountMetadata.handler(async ({ input, context }) => {
		const result = await getAppPolicyMountMetadataForOrganization(
			context.db,
			input.appId,
			requireOrgId(context),
		);
		if (!result) return { app: null, tools: [] };
		return {
			...result,
			app: {
				...result.app,
				metadata: normalizeAppMetadata(getAppMetadataJson(result.app)),
			},
		};
	});

/**
 * Get app with tools by ID (for MCP server tool loading)
 */
export const getByIdWithToolsProcedure = mcpAppsOs.getByIdWithTools.handler(
	async ({ input, context }) => {
		const { db } = context;
		const { appId } = input;
		const orgId = requireOrgId(context);

		const result = await getAppByIdWithToolsForOrganization(db, appId, orgId, {
			toolIds: input.toolIds,
		});

		if (!result) {
			return { app: null, tools: [] };
		}

		const {
			app,
			tools,
			catalogMcp,
			catalogResources,
			catalogResourceTemplates,
			catalogPrompts,
		} = result;
		const metadata = normalizeAppMetadata(getAppMetadataJson(app));
		const [inheritedLogos, source] = await Promise.all([
			getInheritedAppLogos(db, [app]),
			app.sourceAppId && app.catalogAppId
				? getAppByIdForOrganization(db, app.sourceAppId, orgId)
				: null,
		]);

		return {
			app: {
				...toAppDto(app, { metadata: metadata ?? null }),
				inheritedLogoUrl: inheritedLogos.get(app.id) ?? null,
			},
			tools: tools.map(toAppToolDto),
			openApiToolSourceAppId: openApiToolSourceAppId(app, source),
			catalogMcp,
			catalogResources: catalogResources.map(toCatalogMcpSurfaceDto),
			catalogResourceTemplates: catalogResourceTemplates.map(
				toCatalogMcpSurfaceDto,
			),
			catalogPrompts: catalogPrompts.map(toCatalogMcpSurfaceDto),
		};
	},
);
