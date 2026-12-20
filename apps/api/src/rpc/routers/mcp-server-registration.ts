import {
	collectDescopeResourceScopes,
	type RegisteredScopeDefinition,
	toDescopeConnectionScopes,
} from "@tedix/api-contract/utils/mcp-scope-catalog";
import {
	buildTedixMcpAuthorizationAudiences,
	reconcileTedixMcpOwnershipTags,
} from "@tedix/auth/aih-audiences";
import type { AihEnv } from "@tedix/auth/aih-config";
import {
	hardenDescopeMcpServerRegistration,
	loadDescopeMcpServer,
	type McpServerRecord,
} from "@tedix/auth/aih-mcp-server";
import type { DbClient } from "@tedix/db/client";
import { getToolsByAppId } from "@tedix/db/queries/tools/app-tools";
import type { McpConfig } from "@tedix/db/schema/apps";
import { updateMcpServerRegistration } from "../../lib/provider-facts-cache";

export async function extractScopes(
	db: DbClient,
	appId: string,
	mcpConfig: McpConfig | null | undefined,
): Promise<RegisteredScopeDefinition[]> {
	const tools = await getToolsByAppId(db, appId);
	return collectDescopeResourceScopes({
		mcpConfig,
		tools: tools.map((tool) => ({
			name: tool.toolId,
			description: tool.description ?? undefined,
		})),
	});
}

export function withAppRegistrationScopes(
	server: McpServerRecord,
	appSlug: string,
	scopes: RegisteredScopeDefinition[],
	mcpConfig: McpConfig | null | undefined,
): McpServerRecord {
	return {
		...server,
		tags: reconcileTedixMcpOwnershipTags(server.tags, { app: appSlug }),
		approvedScopes: {
			...server.approvedScopes,
			connectionsScopes: toDescopeConnectionScopes(scopes, mcpConfig),
		},
	};
}

export async function refreshDescopeRegistration(
	env: AihEnv,
	resourceId: string,
	appSlug: string,
	scopes: RegisteredScopeDefinition[],
	mcpConfig: McpConfig | null | undefined,
): Promise<void> {
	const server = await loadDescopeMcpServer(env, resourceId);
	const registration = withAppRegistrationScopes(
		{
			...server,
			audienceWhitelist: buildTedixMcpAuthorizationAudiences(appSlug),
		},
		appSlug,
		scopes,
		mcpConfig,
	);
	await updateMcpServerRegistration(
		env,
		hardenDescopeMcpServerRegistration(registration, env),
	);
}
