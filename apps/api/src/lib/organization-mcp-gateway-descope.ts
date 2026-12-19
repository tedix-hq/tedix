import { MCP_GRANULAR_CAPABILITY_SCOPES } from "@tedix/api-contract/schemas/mcp-capability-scopes";
import {
	buildTedixMcpAuthorizationAudiences,
	buildTedixMcpResourceUri,
	reconcileTedixMcpOwnershipTags,
} from "@tedix/auth/aih-audiences";
import type { AihEnv } from "@tedix/auth/aih-config";
import {
	hardenDescopeMcpServerRegistration,
	loadAllDescopeMcpServers,
	type McpServerApprovedScopes,
	type McpServerRecord,
	registerDescopeMcpResource,
} from "@tedix/auth/aih-mcp-server";
import { updateMcpServerRegistration } from "./provider-facts-cache";

const LEGACY_CAPABILITY_SCOPES = new Set([
	"mcp:tedis",
	"mcp:apps",
	"mcp:memory",
	"mcp:skills",
	"mcp:content",
	"mcp:catalog",
	"mcp:observe",
	"mcp:messaging",
	"mcp:settings",
]);

function requireAihEnv(env: CloudflareEnv): AihEnv {
	if (!env.DESCOPE_PROJECT_ID || !env.DESCOPE_MANAGEMENT_KEY) {
		throw new Error("Descope AIH management credentials are not configured");
	}
	return {
		DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
		DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
	};
}

function sameStringSet(
	left: readonly string[] | null | undefined,
	right: readonly string[] | null | undefined,
): boolean {
	return (
		JSON.stringify([...(left ?? [])].sort()) ===
		JSON.stringify([...(right ?? [])].sort())
	);
}

function mergeApprovedScopes(
	existing: McpServerApprovedScopes | null | undefined,
): McpServerApprovedScopes {
	const desired = Object.entries(MCP_GRANULAR_CAPABILITY_SCOPES).map(
		([name, description]) => ({ name, description, optional: true }),
	);
	const desiredNames = new Set(desired.map((scope) => scope.name));
	const retained = (existing?.connectionsScopes ?? []).filter(
		(scope) =>
			!desiredNames.has(scope.name) &&
			!LEGACY_CAPABILITY_SCOPES.has(scope.name),
	);
	return {
		...existing,
		connectionsScopes: [...retained, ...desired],
	};
}

function hasCanonicalServerShape(
	server: McpServerRecord,
	desired: McpServerRecord,
): boolean {
	return (
		server.name === desired.name &&
		(server.description ?? null) === (desired.description ?? null) &&
		sameStringSet(server.audienceWhitelist, desired.audienceWhitelist) &&
		sameStringSet(server.tags, desired.tags) &&
		JSON.stringify(server.approvedScopes ?? {}) ===
			JSON.stringify(desired.approvedScopes ?? {}) &&
		JSON.stringify(server.dynamicRegistration ?? {}) ===
			JSON.stringify(desired.dynamicRegistration ?? {}) &&
		JSON.stringify(server.cimdSettings ?? {}) ===
			JSON.stringify(desired.cimdSettings ?? {}) &&
		(server.loginPageURL ?? server.loginPageUrl ?? null) ===
			(desired.loginPageURL ?? desired.loginPageUrl ?? null)
	);
}

export async function ensureDescopeMcpServer(
	workerEnv: CloudflareEnv,
	input: {
		currentResourceId?: string | null;
		description: string;
		gatewaySlug: string;
		name: string;
	},
): Promise<McpServerRecord> {
	const env = requireAihEnv(workerEnv);
	const audiences = [buildTedixMcpResourceUri(input.gatewaySlug)];
	const ownershipTag = `app:${input.gatewaySlug}`;
	const servers = await loadAllDescopeMcpServers(env);
	const current = input.currentResourceId
		? servers.find((server) => server.id === input.currentResourceId)
		: undefined;
	const candidates = servers.filter(
		(server) =>
			(server.tags ?? []).includes(ownershipTag) ||
			(server.audienceWhitelist ?? []).some((audience) =>
				audiences.includes(audience),
			),
	);

	let server = current;
	if (!server) {
		if (candidates.length > 1) {
			throw new Error(
				`Multiple Descope MCP servers claim gateway ${input.gatewaySlug}`,
			);
		}
		server = candidates[0];
	}

	if (!server) {
		return registerDescopeMcpResource(env, {
			name: input.name,
			description: input.description,
			audienceWhitelist: [buildTedixMcpResourceUri(input.gatewaySlug)],
			tags: reconcileTedixMcpOwnershipTags([], {
				app: input.gatewaySlug,
			}),
			approvedScopes: mergeApprovedScopes(undefined),
		});
	}

	const desired = hardenDescopeMcpServerRegistration(
		{
			...server,
			name: input.name,
			description: input.description,
			audienceWhitelist: buildTedixMcpAuthorizationAudiences(input.gatewaySlug),
			tags: reconcileTedixMcpOwnershipTags(server.tags, {
				app: input.gatewaySlug,
			}),
			approvedScopes: mergeApprovedScopes(server.approvedScopes),
		},
		env,
	);
	return hasCanonicalServerShape(server, desired)
		? server
		: updateMcpServerRegistration(env, desired);
}
