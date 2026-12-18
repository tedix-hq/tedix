import type {
	DescopeAihDriftIssue,
	DescopeAihDriftReport,
} from "@tedix/api-contract/schemas/descope-aih";
import {
	reconcileConnectionScopeMappings,
	connectionScopeMappingValues,
	type ConnectionScopeConfig,
} from "@tedix/api-contract/utils/mcp-scope-catalog";
import {
	buildTedixMcpAuthorizationAudiences,
	parseTedixMcpAudience,
	reconcileTedixMcpOwnershipTags,
	TEDIX_MCP_OWNED_TAG_PREFIXES,
} from "@tedix/auth/aih-audiences";
import {
	normalizeMcpConfig,
	normalizeStrings,
	type DescopeAihDriftSnapshot,
} from "./descope-aih-drift-snapshot";

function isWildcardAudience(audience: string): boolean {
	return audience.includes("*");
}

function isManagedMcpServerTag(tag: string): boolean {
	return TEDIX_MCP_OWNED_TAG_PREFIXES.some((prefix) => tag.startsWith(prefix));
}

export function checkAppServerDrift(
	snapshot: DescopeAihDriftSnapshot,
	apps: DescopeAihDriftReport["d1Apps"],
	addIssue: (issue: DescopeAihDriftIssue) => void,
): void {
	const serversById = new Map(
		snapshot.servers.map((server) => [server.id, server]),
	);
	const d1AppsBySlug = new Map(snapshot.d1Apps.map((app) => [app.slug, app]));
	for (const app of apps) {
		const server = serversById.get(app.descopeResourceId);
		if (!server) {
			addIssue({
				severity: "critical",
				code: "d1_descope_resource_missing",
				resourceType: "d1_app",
				resourceId: app.id,
				resourceName: app.slug,
				message: `D1 app ${app.slug} points at missing Descope MCP server ${app.descopeResourceId}.`,
				details: { descopeResourceId: app.descopeResourceId },
			});
			continue;
		}

		const mapped = reconcileConnectionScopeMappings(
			server.approvedScopes,
			normalizeMcpConfig(
				d1AppsBySlug.get(app.slug)?.metadata,
			) as ConnectionScopeConfig,
		);
		const expectedMappings = connectionScopeMappingValues(mapped);
		const actualMappings = connectionScopeMappingValues(server.approvedScopes);
		if (JSON.stringify(expectedMappings) !== JSON.stringify(actualMappings)) {
			addIssue({
				severity: "warning",
				code: "connection_scope_mapping_drift",
				resourceType: "mcp_server",
				resourceId: server.id,
				resourceName: server.name,
				message: `Descope MCP server ${server.name} connection scope mappings differ from D1.`,
				details: { appId: app.id, expectedMappings, actualMappings },
			});
		}
		const expectedAudiences = buildTedixMcpAuthorizationAudiences(app.slug);
		const actualAudiences = normalizeStrings(server.audienceWhitelist);
		const expectedAudienceSet = new Set(expectedAudiences);
		const actualAudienceSet = new Set(actualAudiences);
		const missingAudiences = expectedAudiences.filter(
			(audience) => !actualAudienceSet.has(audience),
		);
		const wildcardAudiences = actualAudiences.filter(isWildcardAudience);
		const unexpectedAudiences = actualAudiences.filter(
			(audience) => !expectedAudienceSet.has(audience),
		);
		const unknownAudiences = actualAudiences.filter((audience) => {
			if (isWildcardAudience(audience)) return false;
			const parsed = parseTedixMcpAudience(audience);
			return (
				!parsed ||
				parsed.slug !== app.slug ||
				!expectedAudienceSet.has(audience)
			);
		});

		if (missingAudiences.length > 0 || unexpectedAudiences.length > 0) {
			addIssue({
				severity: "warning",
				code: "mcp_server_audience_drift",
				resourceType: "mcp_server",
				resourceId: server.id,
				resourceName: server.name,
				message: `Descope MCP server ${server.name} does not have the exact managed audiences for D1 app ${app.slug}.`,
				details: {
					appId: app.id,
					appSlug: app.slug,
					expectedAudiences,
					actualAudiences,
					missingAudiences,
					unexpectedAudiences,
					unknownAudiences,
				},
			});
		}

		if (wildcardAudiences.length > 0) {
			addIssue({
				severity: "critical",
				code: "mcp_server_audience_wildcard",
				resourceType: "mcp_server",
				resourceId: server.id,
				resourceName: server.name,
				message: `Descope MCP server ${server.name} admits wildcard audiences; Tedix MCP resources require exact origins.`,
				details: { appId: app.id, appSlug: app.slug, wildcardAudiences },
			});
		}

		if (unknownAudiences.length > 0) {
			addIssue({
				severity: "critical",
				code: "mcp_server_audience_unknown",
				resourceType: "mcp_server",
				resourceId: server.id,
				resourceName: server.name,
				message: `Descope MCP server ${server.name} admits audiences outside the managed Tedix environment set for ${app.slug}.`,
				details: { appId: app.id, appSlug: app.slug, unknownAudiences },
			});
		}

		const actualTags = normalizeStrings(server.tags);
		const expectedTags = reconcileTedixMcpOwnershipTags([], {
			app: app.slug,
		});
		const expectedTagSet = new Set(expectedTags);
		const actualManagedTags = actualTags.filter(isManagedMcpServerTag);
		const missingTags = expectedTags.filter((tag) => !actualTags.includes(tag));
		const unexpectedManagedTags = actualManagedTags.filter(
			(tag) => !expectedTagSet.has(tag),
		);
		if (missingTags.length > 0 || unexpectedManagedTags.length > 0) {
			addIssue({
				severity: "warning",
				code: "mcp_server_ownership_tag_drift",
				resourceType: "mcp_server",
				resourceId: server.id,
				resourceName: server.name,
				message: `Descope MCP server ${server.name} has stale or incomplete Tedix ownership tags for D1 app ${app.slug}.`,
				details: {
					appId: app.id,
					appSlug: app.slug,
					expectedTags,
					actualTags,
					missingTags,
					unexpectedManagedTags,
				},
			});
		}
	}
}
