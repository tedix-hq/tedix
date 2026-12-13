/**
 * oRPC Apps Router
 * App CRUD, metadata, capabilities, adapters, tools, and MCP configuration management
 *
 * This router uses contract-first development with oRPC.
 * Shared schemas are imported from @tedix/api-contract package.
 */

import { withCachedCoreRead } from "@tedix/db/core-store/cached";
import { implement } from "@orpc/server";
import { appsContract } from "@tedix/api-contract/contracts/apps";
import type { AppMetadata as ContractAppMetadata } from "@tedix/api-contract/schemas/app";
import { generateScopeManifest } from "@tedix/auth/scope-sync";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getAdaptersByAppId } from "@tedix/db/queries/adapters";
import {
	getAppByDomain,
	getAppById,
	getAppByIdWithToolsForOrganization,
	getAppPolicyMountMetadataForOrganization,
	getAppBySlugWithTools,
	getAppMetadataJson,
	getAppsBySlugsWithTools,
	updateApp,
} from "@tedix/db/queries/app-records";
import { listAppSecrets } from "@tedix/db/queries/app-secrets";
import {
	getAppBySlug,
	getAppsByOrganization,
	getInheritedAppLogos,
} from "@tedix/db/queries/apps";
import { invalidateKernelContextCache } from "../../kernel/context-cache";
import {
	getToolsByAppId,
	listComposerToolsForOrganization,
} from "@tedix/db/queries/tools";
import { appToolComposerCommand } from "@tedix/api-contract/schemas/composer-command";
import { scrapeBrandingFromUrl } from "../../integrations/browser-run/branding";
import { requireAppForOrg } from "../app-scope";
import { requireOrgId } from "../org-scope";
import { AUTHZ, hasRequiredScope } from "../orpc-authorization";
import {
	base,
	type BaseContext,
	createError,
	ErrorCodes,
	skipOutputValidation,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { normalizeAppMetadata } from "./app-metadata";
import {
	backfillAggregateAppIdsProcedure,
	relinkConnectionProviderProcedure,
	renameAppSlugProcedure,
} from "./app-reference-maintenance";
import {
	toAppDto,
	toAppListItem,
	toAppToolDto,
	toCatalogMcpSurfaceDto,
} from "./app-dto";
import {
	getGatewayMembership,
	listGatewayMemberships,
	setGatewayMembership,
} from "./app-gateway-memberships";
import {
	activateConfigVersionProcedure,
	createConfigVersionProcedure,
	listConfigVersionsProcedure,
	publishConfigVersionProcedure,
} from "./apps-config-versions";
import { createAppProcedure, provisionAppProcedure } from "./apps-create";
import {
	deleteAppProcedure,
	getByIdOrSlugProcedure,
	updateAppProcedure,
	updateByIdOrSlugProcedure,
} from "./apps-update";

/**
 * Create the contract implementer with base context
 * This enforces type safety between contract and implementation
 */
const appsOs = implement(appsContract).$context<BaseContext>();

/**
 * Create authenticated implementer - ALL procedures inherit auth
 * This ensures all apps endpoints require authentication
 */
const authedAppsOs = appsOs.use(withAuth);

/**
 * MCP-compatible implementer - accepts service token OR regular auth
 * Used for endpoints called by MCP for routing/lookup:
 * - getBySlugWithTools, getByIdWithTools
 */
const mcpAppsOs = appsOs.use(withAuth).use(AUTHZ.appsRead);

// =============================================================================
// CONTRACT-BASED PROCEDURE IMPLEMENTATIONS
// =============================================================================

export const listComposerCommands = authedAppsOs.listComposerCommands
	.use(AUTHZ.appsRead)
	.handler(async ({ context }) => ({
		commands: (
			await listComposerToolsForOrganization(context.db, requireOrgId(context))
		).map(appToolComposerCommand),
	}));

/**
 * Contract-based list procedure implementation
 * Uses appsContract.list schema enforcement
 */
export const listApps = authedAppsOs.list
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { limit = 20, offset = 0, organizationId: targetOrgId } = input || {};

		// Platform-admin principals may pass `organizationId` to list any org's
		// apps (offboarding flows). Scoped callers fall through to their own org.
		const orgId =
			targetOrgId && isPlatformPrincipal(context)
				? targetOrgId
				: requireOrgId(context);

		return withCachedCoreRead(context.env, db, "apps.list", async (db) => {
			const apps = await getAppsByOrganization(db, orgId);
			const total = apps.length;
			const pagedApps = apps.slice(offset, offset + limit);
			const inheritedLogos = await getInheritedAppLogos(db, pagedApps);

			return {
				data: pagedApps.map((app) =>
					toAppListItem(app, inheritedLogos.get(app.id) ?? null),
				),
				pagination: {
					limit,
					offset,
					total,
					hasMore: offset + limit < total,
				},
			};
		});
	});

/**
 * Contract-based get procedure implementation
 * Uses appsContract.get schema enforcement with appId parameter
 */
export const getApp = authedAppsOs.get
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId } = input;

		const orgId = requireOrgId(context);
		// Platform-admin principals (User JWT with platform-admin role, or API key
		// with platform:admin scope) can read apps in any org — keeps reads
		// consistent with updateAppProcedure/deleteAppProcedure, which already let
		// a platform principal write any org's app. Scoped callers fall through to
		// the same-org check.
		const app = isPlatformPrincipal(context)
			? ((await getAppById(db, appId)) ??
				(() => {
					throw createError(ErrorCodes.NOT_FOUND, "App not found");
				})())
			: await requireAppForOrg(db, orgId, appId);
		const metadata = normalizeAppMetadata(getAppMetadataJson(app));

		return toAppDto(app, { metadata });
	});

/**
 * Contract-based getBySlug procedure implementation
 * Uses appsContract.getBySlug schema enforcement with slug parameter
 */
export const getAppBySlugProcedure = authedAppsOs.getBySlug
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { slug } = input;

		const app = await getAppBySlug(db, slug);

		if (!app) {
			throw createError(ErrorCodes.NOT_FOUND, "App not found");
		}

		// Platform-admin principals can read apps in any org (offboarding scripts).
		// Scoped callers must match the app's org.
		if (!isPlatformPrincipal(context)) {
			const orgId = requireOrgId(context);
			if (!app.organizationId || app.organizationId !== orgId) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"You do not have access to this app",
				);
			}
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

/**
 * Contract-based isSlugAvailable procedure implementation
 * Checks if a slug is available for use
 */
export const isSlugAvailableProcedure = authedAppsOs.isSlugAvailable
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { slug } = input;

		const existingApp = await getAppBySlug(db, slug);

		return {
			available: !existingApp,
		};
	});

// =============================================================================
// MCP-SPECIFIC ENDPOINTS
// =============================================================================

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
		!context.externalAgentPrincipalId &&
		!context.exchangedToken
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
				: await getAppBySlugWithTools(db, slug, { endpointPrefixes, toolIds });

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

		return {
			app: toAppDto(app, { metadata: metadata ?? null }),
			tools: tools.map(toAppToolDto),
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
			results: surfaces.map((result, index) => {
				const slug = input.apps[index]?.slug ?? "";
				if (!result) return { slug, app: null, tools: [] };
				const {
					app,
					tools,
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
		const inheritedLogos = await getInheritedAppLogos(db, [app]);

		return {
			app: {
				...toAppDto(app, { metadata: metadata ?? null }),
				inheritedLogoUrl: inheritedLogos.get(app.id) ?? null,
			},
			tools: tools.map(toAppToolDto),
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
				ErrorCodes.INTERNAL_SERVER_ERROR,
				scrape.error || "Failed to refresh branding",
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

/**
 * Get app integrations (aggregate endpoint for Tedix OS)
 * Reduces round-trips by fetching tools, adapters, CSP domains, secrets, and capabilities
 */
export const getIntegrationsProcedure = authedAppsOs.getIntegrations
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId } = input;

		const orgId = requireOrgId(context);
		const app = await requireAppForOrg(db, orgId, appId);

		// Fetch all integration data in parallel
		const [tools, adapters, secrets] = await Promise.all([
			getToolsByAppId(db, appId),
			getAdaptersByAppId(db, appId),
			listAppSecrets(db, appId),
		]);

		// Extract capabilities from app metadata
		const metadata = normalizeAppMetadata(getAppMetadataJson(app));
		const capabilities = metadata?.capabilities ?? null;

		return {
			tools: tools.map((tool: (typeof tools)[number]) => ({
				id: tool.id,
				toolId: tool.toolId,
				title: tool.title,
				description: tool.description,
				enabled: tool.enabled ?? false,
				widgetKey: tool.widgetKey,
				sortOrder: tool.sortOrder ?? 0,
			})),
			adapters: adapters.map((adapter) => ({
				id: adapter.id,
				name: adapter.name,
				adapterType: adapter.adapterType,
				enabled: adapter.enabled ?? false,
				priority: adapter.priority ?? 0,
			})),
			secrets: secrets.map((secret) => ({
				id: secret.id,
				name: secret.name,
				hint: secret.hint,
				createdAt: secret.createdAt,
			})),
			capabilities,
		};
	});

/**
 * Generate scope manifest for an app's MCP server
 * Used by operators to configure Descope policies in the console
 */
export const getScopeManifestProcedure = authedAppsOs.getScopeManifest
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId } = input;

		const orgId = requireOrgId(context);
		const app = await requireAppForOrg(db, orgId, appId);

		// Fetch tools for this app
		const tools = await getToolsByAppId(db, appId);

		const metadata = normalizeAppMetadata(getAppMetadataJson(app));
		const mcpConfig = (metadata as ContractAppMetadata | null)?.mcpConfig;

		const descopeResourceId = mcpConfig?.descopeResourceId ?? "";
		const serverUrl = `https://${app.slug}.mcp.tedix.dev`;

		const manifest = generateScopeManifest({
			serverUrl,
			descopeResourceId,
			// The full auth shape, not just the name: the resolver promotes
			// destructive/private/auth-required tools above their namespace
			// fallback, so dropping these fields would under-report the scopes the
			// edge actually demands. Disabled rows are still listed — they report
			// the scope they WOULD require once enabled.
			tools: tools.map((t) => ({
				name: t.toolId,
				description: t.description ?? undefined,
				toolTypeId: t.toolTypeId,
				config: t.config,
				annotations: t.annotations as never,
				writeCapability: t.writeCapability as never,
				authRequired: t.authRequired ?? undefined,
				visibility: t.visibility ?? undefined,
			})),
			mcpConfig: mcpConfig as Record<string, unknown> | undefined,
			scopeDescriptions: mcpConfig?.scopeDescriptions ?? undefined,
		});

		return manifest;
	});

/**
 * Contract-based router using os.router() pattern
 * This enforces that all procedures match the contract
 */
export const appsContractRouter = appsOs.router({
	list: skipOutputValidation(listApps),
	listComposerCommands,
	get: skipOutputValidation(getApp),
	getBySlug: skipOutputValidation(getAppBySlugProcedure),
	create: createAppProcedure,
	provision: provisionAppProcedure,
	getGatewayMembership,
	listGatewayMemberships,
	setGatewayMembership,
	update: updateAppProcedure,
	delete: deleteAppProcedure,
	isSlugAvailable: skipOutputValidation(isSlugAvailableProcedure),
	refreshBranding: refreshBrandingProcedure,
	getIntegrations: skipOutputValidation(getIntegrationsProcedure),
	getScopeManifest: skipOutputValidation(getScopeManifestProcedure),
	// Config versioning
	listConfigVersions: skipOutputValidation(listConfigVersionsProcedure),
	createConfigVersion: createConfigVersionProcedure,
	publishConfigVersion: publishConfigVersionProcedure,
	activateConfigVersion: activateConfigVersionProcedure,
	// MCP-specific endpoints
	getByDomain: skipOutputValidation(getByDomainProcedure),
	getBySlugWithTools: skipOutputValidation(getBySlugWithToolsProcedure),
	getBySlugsWithTools: skipOutputValidation(getBySlugsWithToolsProcedure),
	getByIdWithTools: skipOutputValidation(getByIdWithToolsProcedure),
	getPolicyMountMetadata: getPolicyMountMetadataProcedure,
	// MCP/Code Mode friendly endpoints (accept UUID or slug)
	getByIdOrSlug: skipOutputValidation(getByIdOrSlugProcedure),
	updateByIdOrSlug: updateByIdOrSlugProcedure,
	// Platform-admin cross-organization reference repair (dry run by default)
	backfillAggregateAppIds: backfillAggregateAppIdsProcedure,
	renameSlug: renameAppSlugProcedure,
	relinkConnectionProvider: relinkConnectionProviderProcedure,
});
