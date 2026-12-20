import {
	ConnectionAllowedResourcesSchema,
	type ConnectionAllowedResources,
} from "@tedix/api-contract/schemas/connection-credentials";
import type { ConnectionProviderTemplate } from "@tedix/api-contract/schemas/connection-provider-templates";
import { coreTable } from "../core-store/client";
import { anyIds } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import type { ConnectionProviderRow } from "../schema/connection-providers";
import { organizations } from "../schema/organizations";

type OrganizationConnectionAllowedResources = Array<{
	providerId: string;
	allowedResources: ConnectionAllowedResources | null;
}>;

/** Connection resource limits of several organizations, for `db.batch()` composition. */
export function buildOrganizationConnectionLimitsStatement(
	db: DbQueryClient,
	organizationIds: readonly string[],
) {
	const table = coreTable(db, organizations);
	return db
		.select({ organizationId: table.id, metadata: table.metadata })
		.from(table)
		.where(anyIds(db, table.id, [...new Set(organizationIds)]));
}

/** Resolve provider limits from a row read by {@link buildOrganizationConnectionLimitsStatement}. */
export function organizationConnectionAllowedResources(
	row:
		| { metadata: (typeof organizations.$inferSelect)["metadata"] }
		| undefined,
	providerIds: readonly string[],
): OrganizationConnectionAllowedResources {
	const ids = [...new Set(providerIds)];
	if (!ids.length) return [];
	if (!row)
		throw new Error(
			"Organization not found while resolving connection resources",
		);
	const limits = row.metadata?.connectionResourceLimits ?? {};
	return ids.map((providerId) => {
		const key = encodeURIComponent(providerId);
		return {
			providerId,
			allowedResources: ConnectionAllowedResourcesSchema.nullable().parse(
				Object.hasOwn(limits, key) ? limits[key] : null,
			),
		};
	});
}

export function toConnectionProviderTemplate(
	row: ConnectionProviderRow,
): ConnectionProviderTemplate {
	return {
		id: row.id,
		defaultDataSensitivity: row.defaultDataSensitivity,
		name: row.name,
		description: row.description,
		icon: row.icon,
		category: row.category,
		type: row.type,
		requiredScopes: row.requiredScopes ?? [],
		supportedScopes: row.supportedScopes ?? [],
		recommendedScope: row.recommendedScope,
		descopeAppId: row.descopeAppId ?? undefined,
		descopeAppAliases: row.descopeAppAliases ?? undefined,
		credentialProfile: row.credentialProfile ?? undefined,
		oauthConfig: row.oauthConfig ?? undefined,
		pinnedIssuer: row.pinnedIssuer ?? undefined,
		authorizationResponseIssSupported:
			row.authorizationResponseIssSupported ?? undefined,
		registrationProvenance: row.registrationProvenance ?? undefined,
		dcrException: row.dcrException ?? undefined,
	};
}

/** Index an already-fetched provider list so callers can avoid per-provider queries. */
export function buildConnectionProviderMaps(
	providers: ConnectionProviderTemplate[],
): {
	byId: Map<string, ConnectionProviderTemplate>;
	byDescopeAppId: Map<string, ConnectionProviderTemplate>;
} {
	const byId = new Map<string, ConnectionProviderTemplate>();
	const byDescopeAppId = new Map<string, ConnectionProviderTemplate>();
	for (const provider of providers) {
		byId.set(provider.id, provider);
		if (provider.descopeAppId) {
			byDescopeAppId.set(provider.descopeAppId, provider);
		}
		for (const alias of provider.descopeAppAliases ?? []) {
			byDescopeAppId.set(alias, provider);
		}
	}
	return { byId, byDescopeAppId };
}

/**
 * Fill a credential template (e.g. Descope Token Vault opaque-value template
 * "{projectId}:{managementKey}") from collected field values. Pure string
 * templating with no registry or DB dependency.
 */
export function applyConnectionCredentialTemplate(
	template: string,
	fields: Record<string, string>,
): string {
	return template.replace(/\{([a-zA-Z_]\w*)\}/g, (_match, key: string) => {
		const value = fields[key];
		if (value == null) {
			throw new Error(`Missing credential field: ${key}`);
		}
		return value.trim();
	});
}
