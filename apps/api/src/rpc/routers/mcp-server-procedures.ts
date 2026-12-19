import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { implement } from "@orpc/server";
import { mcpServerContract } from "@tedix/api-contract/contracts/mcp-server";
import {
	buildTedixMcpAuthorizationAudiences,
	buildTedixMcpResourceUri,
	reconcileTedixMcpOwnershipTags,
} from "@tedix/auth/aih-audiences";
import {
	hardenDescopeMcpServerRegistration,
	loadDescopeMcpServer,
	registerDescopeMcpResource,
} from "@tedix/auth/aih-mcp-server";
import { updateMcpServerRegistration } from "../../lib/provider-facts-cache";
import {
	buildDescopeMcpDiscoveryUrl,
	getDescopeBaseUrl,
	resolveDescopeMcpScopeSyncConfig,
} from "@tedix/auth/descope-mcp";
import {
	collectDescopeResourceScopes,
	toDescopeConnectionScopes,
} from "@tedix/api-contract/utils/mcp-scope-catalog";
import type { DbClient } from "@tedix/db/client";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { getToolsByAppId } from "@tedix/db/queries/tools/app-tools";
import type { McpConfig } from "@tedix/db/schema/apps";
import { requireAppForOrgOrNotFound } from "../app-scope";
import { withOrg } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import {
	buildUpdatedMcpConfig,
	callDescope,
	descopeGatewayError,
	persistMcpConfig,
} from "./mcp-server-descope";

export const mcpServerOs = implement(mcpServerContract).$context<BaseContext>();
export const authedMcpServerOs = mcpServerOs.use(withAuth);

async function extractScopes(
	db: DbClient,
	appId: string,
	mcpConfig: McpConfig | null | undefined,
): Promise<Array<{ name: string; description: string }>> {
	const tools = await getToolsByAppId(db, appId);
	return collectDescopeResourceScopes({
		mcpConfig,
		tools: tools.map((tool) => ({
			name: tool.toolId,
			description: tool.description ?? undefined,
		})),
	});
}

export const registerProcedure = authedMcpServerOs.register
	.use(AUTHZ.appsWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { db, env } = context;
		const { appId } = input;

		const orgId = context.organizationId;
		const app = await requireAppForOrgOrNotFound(db, orgId, appId);
		const metadata = getAppMetadataJson(app);
		const mcpConfig = metadata?.mcpConfig;
		const baseUrl = getDescopeBaseUrl(env);
		const projectId = env.DESCOPE_PROJECT_ID;
		if (!projectId) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Descope configuration missing (DESCOPE_PROJECT_ID)",
			);
		}

		const scopes = await extractScopes(db, appId, mcpConfig);
		if (mcpConfig?.descopeResourceId) {
			const registeredResourceId = mcpConfig.descopeResourceId as string;
			await callDescope("registration refresh", async () => {
				const existing = await loadDescopeMcpServer(env, registeredResourceId);
				await updateMcpServerRegistration(
					env,
					hardenDescopeMcpServerRegistration(
						{
							...existing,
							audienceWhitelist: buildTedixMcpAuthorizationAudiences(app.slug),
							tags: reconcileTedixMcpOwnershipTags(existing.tags, {
								app: app.slug,
							}),
							approvedScopes: {
								...existing.approvedScopes,
								connectionsScopes: toDescopeConnectionScopes(scopes, mcpConfig),
							},
						},
						env,
					),
				);
			});
			return {
				descopeResourceId: mcpConfig.descopeResourceId as string,
				discoveryUrl: buildDescopeMcpDiscoveryUrl({
					baseUrl,
					projectId,
					resourceId: mcpConfig.descopeResourceId as string,
				}),
				status: "already_exists" as const,
			};
		}

		const server = await callDescope("registration", () =>
			registerDescopeMcpResource(env, {
				name: mcpConfig?.serverName ?? `${app.name} MCP`,
				description: app.description ?? `MCP Server for ${app.name}`,
				audienceWhitelist: [buildTedixMcpResourceUri(app.slug)],
				approvedScopes: {
					connectionsScopes: toDescopeConnectionScopes(scopes, mcpConfig),
				},
				tags: reconcileTedixMcpOwnershipTags([], { app: app.slug }),
			}),
		);
		const descopeResourceId = server.id;

		if (!descopeResourceId) {
			console.error("[MCP Server] Descope response missing server ID");
			throw createError(
				ErrorCodes.BAD_GATEWAY,
				"Descope returned an incomplete MCP server response.",
			);
		}

		await persistMcpConfig(
			db,
			appId,
			metadata,
			buildUpdatedMcpConfig({
				mcpConfig,
				changes: { descopeResourceId },
				scopeSyncChanges: { lastError: null },
			}),
		);

		const discoveryUrl = buildDescopeMcpDiscoveryUrl({
			baseUrl,
			projectId,
			resourceId: descopeResourceId,
		});

		const { auditActor, emitAuditEvent } = await import("../audit-helpers");
		const { actorId, actorType, actorMetadata, platformAdmin } =
			auditActor(context);
		await emitAuditEvent(db, {
			organizationId: orgId,
			actorId,
			actorType,
			action: "mcp_server.registered",
			resourceType: "app",
			resourceId: appId,
			metadata: { ...actorMetadata, platformAdmin, descopeResourceId },
		});

		return {
			descopeResourceId,
			discoveryUrl,
			status: "created" as const,
		};
	});

export const adoptResourceProcedure = authedMcpServerOs.adoptResource
	.use(AUTHZ.platformAdmin)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { db, env } = context;
		const orgId = context.organizationId;
		const app = await requireAppForOrgOrNotFound(db, orgId, input.appId);
		const metadata = getAppMetadataJson(app);
		const mcpConfig = metadata?.mcpConfig;
		const projectId = env.DESCOPE_PROJECT_ID;
		if (!projectId) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Descope configuration missing (DESCOPE_PROJECT_ID)",
			);
		}
		const resource = await callDescope("resource load", () =>
			loadDescopeMcpServer(env, input.descopeResourceId),
		);
		const expectedAudience = buildTedixMcpResourceUri(app.slug);
		if (
			resource.audienceWhitelist?.length !== 1 ||
			resource.audienceWhitelist[0] !== expectedAudience
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Descope Resource must expose exactly ${expectedAudience}`,
			);
		}

		const scopes = await extractScopes(db, app.id, mcpConfig);
		await callDescope("resource adoption", () =>
			updateMcpServerRegistration(env, {
				...resource,
				tags: reconcileTedixMcpOwnershipTags(resource.tags, { app: app.slug }),
				approvedScopes: {
					...resource.approvedScopes,
					connectionsScopes: toDescopeConnectionScopes(scopes, mcpConfig),
				},
			}),
		);

		const previousDescopeResourceId =
			typeof mcpConfig?.descopeResourceId === "string"
				? mcpConfig.descopeResourceId
				: null;
		await persistMcpConfig(
			db,
			app.id,
			metadata,
			buildUpdatedMcpConfig({
				mcpConfig,
				changes: { descopeResourceId: input.descopeResourceId },
				scopeSyncChanges: { lastError: null },
			}),
		);

		const { auditActor, emitAuditEvent } = await import("../audit-helpers");
		const { actorId, actorType, actorMetadata, platformAdmin } =
			auditActor(context);
		await emitAuditEvent(db, {
			organizationId: orgId,
			actorId,
			actorType,
			action: "mcp_server.resource_adopted",
			resourceType: "app",
			resourceId: app.id,
			metadata: {
				...actorMetadata,
				platformAdmin,
				previousDescopeResourceId,
				descopeResourceId: input.descopeResourceId,
			},
		});

		return {
			descopeResourceId: input.descopeResourceId,
			previousDescopeResourceId,
			discoveryUrl: buildDescopeMcpDiscoveryUrl({
				baseUrl: getDescopeBaseUrl(env),
				projectId,
				resourceId: input.descopeResourceId,
			}),
		};
	});

export const syncScopesProcedure = authedMcpServerOs.syncScopes
	.use(AUTHZ.appsWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { db, env } = context;
		const { appId } = input;

		const orgId = context.organizationId;
		const app = await requireAppForOrgOrNotFound(db, orgId, appId);
		const metadata = getAppMetadataJson(app);
		const mcpConfig = metadata?.mcpConfig;
		const scopes = await extractScopes(db, appId, mcpConfig);
		const syncConfig = resolveDescopeMcpScopeSyncConfig(mcpConfig);
		const syncedAt = new Date().toISOString();

		const descopeResourceId = mcpConfig?.descopeResourceId as
			| string
			| undefined;
		const syncsWithDescope = syncConfig.strategy === "descope-api";

		if (syncsWithDescope) {
			if (!descopeResourceId) {
				throw createError(
					ErrorCodes.PRECONDITION_FAILED,
					"MCP Server not registered in Descope. Call register first.",
				);
			}

			try {
				const server = await loadDescopeMcpServer(env, descopeResourceId);
				await updateMcpServerRegistration(
					env,
					hardenDescopeMcpServerRegistration(
						{
							...server,
							audienceWhitelist: buildTedixMcpAuthorizationAudiences(app.slug),
							tags: reconcileTedixMcpOwnershipTags(server.tags, {
								app: app.slug,
							}),
							approvedScopes: {
								...server.approvedScopes,
								connectionsScopes: toDescopeConnectionScopes(scopes, mcpConfig),
							},
						},
						env,
					),
				);
			} catch (error) {
				const message =
					error instanceof Error ? error.message : "Descope scope sync failed";
				console.error("[MCP Server] Descope scope sync failed", {
					exception: safeExceptionTopology(error),
				});
				await persistMcpConfig(
					db,
					appId,
					metadata,
					buildUpdatedMcpConfig({
						mcpConfig,
						changes: {},
						scopeSyncChanges: {
							lastError: message,
						},
					}),
				);
				throw descopeGatewayError(error);
			}
		}

		await persistMcpConfig(
			db,
			appId,
			metadata,
			buildUpdatedMcpConfig({
				mcpConfig,
				changes: { lastScopesSyncedAt: syncedAt },
				scopeSyncChanges: {
					lastSyncedAt: syncedAt,
					lastError: null,
				},
			}),
		);

		const { auditActor, emitAuditEvent } = await import("../audit-helpers");
		const { actorId, actorType, actorMetadata, platformAdmin } =
			auditActor(context);
		await emitAuditEvent(db, {
			organizationId: orgId,
			actorId,
			actorType,
			action: "mcp_server.scopes_synced",
			resourceType: "app",
			resourceId: appId,
			metadata: {
				...actorMetadata,
				platformAdmin,
				descopeResourceId,
				strategy: syncConfig.strategy,
				scopeCount: scopes.length,
			},
		});

		console.log(
			syncsWithDescope
				? `[MCP Server] Synced ${scopes.length} scopes to Descope: app=${app.slug}`
				: `[MCP Server] Refreshed ${scopes.length} scopes from protected resource metadata: app=${app.slug}`,
		);

		return {
			synced: true,
			scopeCount: scopes.length,
			strategy: syncConfig.strategy,
			message: syncsWithDescope
				? "Scopes were synced to Descope management API."
				: "Scopes are served from OAuth protected resource metadata; no Descope management API sync was needed.",
		};
	});

export const getStatusProcedure = authedMcpServerOs.getStatus
	.use(AUTHZ.appsRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId } = input;

		const orgId = context.organizationId;
		const app = await requireAppForOrgOrNotFound(db, orgId, appId);
		const metadata = getAppMetadataJson(app);
		const mcpConfig = metadata?.mcpConfig;
		const syncConfig = resolveDescopeMcpScopeSyncConfig(mcpConfig);
		const descopeResourceId = (mcpConfig?.descopeResourceId as string) ?? null;
		const lastSyncedAt =
			syncConfig.lastSyncedAt ??
			(mcpConfig?.lastScopesSyncedAt as string) ??
			null;

		return {
			registered: !!descopeResourceId,
			descopeResourceId,
			scopesSynced: !!lastSyncedAt,
			lastSyncedAt: lastSyncedAt,
			scopeSyncStrategy: syncConfig.strategy,
			lastSyncError: syncConfig.lastError,
		};
	});
