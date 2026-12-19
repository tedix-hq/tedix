import {
	buildTedixMcpAuthorizationAudiences,
	reconcileTedixMcpOwnershipTags,
} from "@tedix/auth/aih-audiences";
import {
	loadAllDescopeMcpServers,
	loadDescopeMcpServer,
	registerDescopeMcpResource,
} from "@tedix/auth/aih-mcp-server";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { loadDescopeAihD1SnapshotRows } from "@tedix/db/queries/descope-aih-drift";
import {
	deleteMcpServerRegistration,
	updateMcpServerRegistration,
} from "../../lib/provider-facts-cache";
import { syncDeclaredConnectionScopes } from "../../services/connection-scope-sync";
import {
	extractMcpApprovedScopeNames,
	extractMcpDefaultGrantedScopeNames,
	isPlatformOperatorMcpResource,
	reconcileMcpPlatformScopes,
} from "../../services/descope-mcp-server-reconcile";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { requireAihEnv } from "./descope-aih-env";
import {
	assertAihManagementAccess,
	authedOs,
	sameStringSet,
} from "./descope-aih-shared";

export const listMcpServersProcedure = authedOs.listMcpServers
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context }) => {
		assertAihManagementAccess(context);
		const aihEnv = requireAihEnv(context.env);
		const servers = await loadAllDescopeMcpServers(aihEnv);
		return { servers };
	});

export const loadMcpServerProcedure = authedOs.loadMcpServer
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		assertAihManagementAccess(context);
		const aihEnv = requireAihEnv(context.env);
		const server = await loadDescopeMcpServer(aihEnv, input.mcpServerId);
		return { server };
	});

export const createMcpServerProcedure = authedOs.createMcpServer
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		assertAihManagementAccess(context);
		const aihEnv = requireAihEnv(context.env);
		const server = await registerDescopeMcpResource(aihEnv, {
			name: input.name,
			description: input.description,
			audienceWhitelist: input.audienceWhitelist,
			approvedScopes: input.approvedScopes,
			approvedCallbackUrls: input.approvedCallbackUrls,
			dynamicRegistration: input.dynamicRegistration,
			cimdSettings: input.cimdSettings,
			sessionSettings: input.sessionSettings,
			tags: input.tags,
			logo: input.logo,
			skipConsentScreen: input.skipConsentScreen,
			forceAddAllAuthorizationInfo: input.forceAddAllAuthorizationInfo,
		});
		return { server };
	});

export const updateMcpServerProcedure = authedOs.updateMcpServer
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		assertAihManagementAccess(context);
		const aihEnv = requireAihEnv(context.env);
		const server = await updateMcpServerRegistration(aihEnv, input.server);
		return { server };
	});

export const deleteMcpServerProcedure = authedOs.deleteMcpServer
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		assertAihManagementAccess(context);
		const aihEnv = requireAihEnv(context.env);
		await deleteMcpServerRegistration(aihEnv, input.mcpServerId);
		return { success: true as const };
	});

export const reconcileMcpAppServersProcedure = authedOs.reconcileMcpAppServers
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		assertAihManagementAccess(context);
		const dryRun = input.dryRun ?? true;
		const appFilter = input.appIds ? new Set(input.appIds) : null;
		const aihEnv = requireAihEnv(context.env);
		const [{ appRows }, servers] = await Promise.all([
			loadDescopeAihD1SnapshotRows(context.db),
			loadAllDescopeMcpServers(aihEnv),
		]);
		const serverById = new Map(servers.map((server) => [server.id, server]));
		const actions = [];

		for (const app of appRows.sort((a, b) => a.slug.localeCompare(b.slug))) {
			if (appFilter && !appFilter.has(app.id)) continue;
			const metadata = getAppMetadataJson(app);
			const mcpServerId = metadata?.mcpConfig?.descopeResourceId;
			if (typeof mcpServerId !== "string" || !mcpServerId) continue;
			const server = serverById.get(mcpServerId);
			const before = {
				audienceWhitelist: [...(server?.audienceWhitelist ?? [])],
				tags: [...(server?.tags ?? [])],
				approvedScopes: extractMcpApprovedScopeNames(server?.approvedScopes),
				defaultGrantedScopes: extractMcpDefaultGrantedScopeNames(
					server?.approvedScopes,
				),
			};
			const approvedScopes = reconcileMcpPlatformScopes(
				server?.approvedScopes,
				{
					allowPlatformAdmin: isPlatformOperatorMcpResource(app.slug),
				},
			);
			const after = {
				audienceWhitelist: buildTedixMcpAuthorizationAudiences(app.slug),
				tags: reconcileTedixMcpOwnershipTags(server?.tags, { app: app.slug }),
				approvedScopes: extractMcpApprovedScopeNames(approvedScopes),
				defaultGrantedScopes:
					extractMcpDefaultGrantedScopeNames(approvedScopes),
			};

			if (!server) {
				actions.push({
					appId: app.id,
					appSlug: app.slug,
					mcpServerId,
					serverName: null,
					action: "missing" as const,
					before,
					after,
				});
				continue;
			}

			const changed =
				!sameStringSet(before.audienceWhitelist, after.audienceWhitelist) ||
				!sameStringSet(before.tags, after.tags) ||
				!sameStringSet(before.approvedScopes, after.approvedScopes) ||
				!sameStringSet(before.defaultGrantedScopes, after.defaultGrantedScopes);
			if (changed && !dryRun) {
				const updated = await updateMcpServerRegistration(aihEnv, {
					...server,
					audienceWhitelist: after.audienceWhitelist,
					tags: after.tags,
					approvedScopes,
				});
				if (
					!sameStringSet(
						updated.audienceWhitelist ?? [],
						after.audienceWhitelist,
					) ||
					!sameStringSet(updated.tags ?? [], after.tags) ||
					!sameStringSet(
						extractMcpApprovedScopeNames(updated.approvedScopes),
						after.approvedScopes,
					) ||
					!sameStringSet(
						extractMcpDefaultGrantedScopeNames(updated.approvedScopes),
						after.defaultGrantedScopes,
					)
				) {
					throw createError(
						ErrorCodes.CONFLICT,
						`Descope MCP server ${mcpServerId} failed desired-state readback`,
					);
				}
			}

			const connectionScopes = await syncDeclaredConnectionScopes({
				db: context.db,
				env: aihEnv,
				config: metadata?.mcpConfig ?? {},
				appSlug: app.slug,
				syncProviderDefaults: true,
				dryRun,
			});
			actions.push({
				appId: app.id,
				appSlug: app.slug,
				mcpServerId,
				serverName: server.name,
				connectionScopes,
				action:
					changed ||
					connectionScopes.mappingChanged ||
					connectionScopes.defaults.some((entry) => entry.changed)
						? dryRun
							? ("would_update" as const)
							: ("updated" as const)
						: ("skipped" as const),
				before,
				after,
			});
		}

		return {
			dryRun,
			examined: actions.length,
			changed: actions.filter((action) =>
				["would_update", "updated"].includes(action.action),
			).length,
			actions,
		};
	});
