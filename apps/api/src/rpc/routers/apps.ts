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
import { getAdaptersByAppId } from "@tedix/db/queries/adapters";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { listAppSecrets } from "@tedix/db/queries/app-secrets";
import { getToolsByAppId } from "@tedix/db/queries/tools/app-tools";
import { requireAppForOrg } from "../app-scope";
import { requireOrgId } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, skipOutputValidation } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { normalizeAppMetadata } from "./app-metadata";
import {
	relinkConnectionProviderProcedure,
	renameAppSlugProcedure,
} from "./app-reference-maintenance";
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
import { getApp, listApps, listComposerCommands } from "./apps-read";
import {
	getAppBySlugProcedure,
	isSlugAvailableProcedure,
	refreshBrandingProcedure,
} from "./apps-slug-branding";
import {
	deleteAppProcedure,
	getByIdOrSlugProcedure,
	updateAppProcedure,
	updateByIdOrSlugProcedure,
} from "./apps-update";

const appsOs = implement(appsContract).$context<BaseContext>();
const authedAppsOs = appsOs.use(withAuth);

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
