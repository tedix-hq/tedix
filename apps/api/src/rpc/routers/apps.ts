/**
 * oRPC Apps Router
 * App CRUD, metadata, capabilities, adapters, tools, and MCP configuration management
 *
 * This router uses contract-first development with oRPC.
 * Shared schemas are imported from @tedix/api-contract package.
 */

import { implement } from "@orpc/server";
import { appsContract } from "@tedix/api-contract/contracts/apps";
import type { AppMetadata as ContractAppMetadata } from "@tedix/api-contract/schemas/app";
import { generateScopeManifest } from "@tedix/auth/scope-sync";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getAdaptersByAppId } from "@tedix/db/queries/adapters";
import {
	getAppById,
	getAppMetadataJson,
	updateApp,
} from "@tedix/db/queries/app-records";
import { listAppSecrets } from "@tedix/db/queries/app-secrets";
import {
	getAppBySlug,
	getAppsByOrganization,
	getInheritedAppLogos,
} from "@tedix/db/queries/apps";
import { invalidateKernelContextCache } from "../../kernel/context-cache";
import { getToolsByAppId } from "@tedix/db/queries/tools/app-tools";
import { listComposerToolsForOrganization } from "@tedix/db/queries/tools/discovery";
import { appToolComposerCommand } from "@tedix/api-contract/schemas/composer-command";
import { scrapeBrandingFromUrl } from "../../integrations/browser-run/branding";
import { requireAppForOrg } from "../app-scope";
import { requireOrgId } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import {
	type BaseContext,
	createError,
	ErrorCodes,
	skipOutputValidation,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { normalizeAppMetadata } from "./app-metadata";
import {
	relinkConnectionProviderProcedure,
	renameAppSlugProcedure,
} from "./app-reference-maintenance";
import { toAppDto, toAppListItem } from "./app-dto";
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
import { createAppProcedure } from "./apps-create";
import {
	getByDomainProcedure,
	getByIdWithToolsProcedure,
	getBySlugsWithToolsProcedure,
	getBySlugWithToolsProcedure,
	getPolicyMountMetadataProcedure,
} from "./apps-mcp-discovery";
import { provisionAppProcedure } from "./apps-provision";
import {
	deleteAppProcedure,
	getByIdOrSlugProcedure,
	updateAppProcedure,
	updateByIdOrSlugProcedure,
} from "./apps-update";

export {
	getByDomainProcedure,
	getByIdWithToolsProcedure,
	getBySlugsWithToolsProcedure,
	getBySlugWithToolsProcedure,
	getPolicyMountMetadataProcedure,
};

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

		// The primary: the OS refetches this list right after an app write.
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
	renameSlug: renameAppSlugProcedure,
	relinkConnectionProvider: relinkConnectionProviderProcedure,
});
