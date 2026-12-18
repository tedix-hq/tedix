import type { ConnectionCredentialProfile } from "@tedix/api-contract/schemas/connection-provider-templates";
import {
	ConnectionCredentialProfileSchema,
	type ConnectionToolCapability,
} from "@tedix/api-contract/schemas/connections";
import { parseToolPolicyMetadata } from "@tedix/api-contract/schemas/tool-policy-metadata";
import {
	listAppReferenceMetadataByOrganization,
	listAppReferenceMetadataByIds,
	listAppReferenceMetadataBySlugs,
} from "@tedix/db/queries/apps";
import { getAggregateAllowedSourceOrganizationIds } from "@tedix/db/queries/app-aggregate-sources";
import { listConnectionToolPoliciesByAppIds } from "@tedix/db/queries/tools/discovery";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { BaseContext } from "../../orpc";
import { normalizeRequestedScopes } from "./url-and-scopes";

type ReferencedProviders = {
	references: Map<
		string,
		Array<{
			appId: string;
			appSlug: string;
			appName: string;
			source: "app" | "tool" | "aggregate";
		}>
	>;
	complete: boolean;
	personalAccountReferences: Map<string, Set<string | null>>;
	ids: Set<string>;
	credentialProfiles: Map<string, ConnectionCredentialProfile>;
	connectionScopes: Map<string, string[]>;
	toolCapabilities: Map<string, ConnectionToolCapability[]>;
	toolCapabilitiesComplete: Map<string, boolean>;
};

function readCredentialProfile(
	value: unknown,
): ConnectionCredentialProfile | null {
	const parsed = ConnectionCredentialProfileSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

function rememberReferencedProvider(
	referenced: ReferencedProviders,
	providerId: unknown,
	profileValue?: unknown,
	scopesValue?: unknown,
): void {
	if (typeof providerId !== "string" || providerId.length === 0) return;
	referenced.ids.add(providerId);
	if (!referenced.credentialProfiles.has(providerId)) {
		const profile = readCredentialProfile(profileValue);
		if (profile) referenced.credentialProfiles.set(providerId, profile);
	}
	const scopes = Array.isArray(scopesValue)
		? normalizeRequestedScopes(
				scopesValue.filter(
					(scope): scope is string => typeof scope === "string",
				),
			)
		: undefined;
	if (scopes) {
		referenced.connectionScopes.set(providerId, [
			...new Set([
				...(referenced.connectionScopes.get(providerId) ?? []),
				...scopes,
			]),
		]);
	}
}

/**
 * Walk the org's apps + their tools (recursively through `aggregateApps`),
 * return the set of Descope outbound app IDs they reference. Sources:
 *
 *   1. App's `mcpConfig.connectionProviderId` (base/proxy provisioning default).
 *   2. App tools' `config.auth.connectionId` (tool-level auth).
 *   3. Same as (1) and (2) walked through every aggregated app, including
 *      platform base apps owned by other orgs (typically `org_tedix`).
 *
 * Recursion keeps aggregator bundles honest: if an app aggregates another
 * base app whose tools carry `auth.connectionId: "firecrawl"`,
 * the OS "Used by your apps" filter still shows Firecrawl.
 *
 * Bounded by a visited set to handle accidental cycles in `aggregateApps`.
 */
export async function collectReferencedProviders(
	db: BaseContext["db"],
	orgId: string,
	options: { includeToolReferences?: boolean } = {},
): Promise<ReferencedProviders> {
	const referenced: ReferencedProviders = {
		references: new Map(),
		complete: true,
		personalAccountReferences: new Map(),
		ids: new Set<string>(),
		credentialProfiles: new Map<string, ConnectionCredentialProfile>(),
		connectionScopes: new Map<string, string[]>(),
		toolCapabilities: new Map<string, ConnectionToolCapability[]>(),
		toolCapabilitiesComplete: new Map<string, boolean>(),
	};
	const recordPersonalReference = (
		providerId: unknown,
		scope: unknown,
		pin: unknown,
	) => {
		if (
			typeof providerId !== "string" ||
			(scope !== "user" && scope !== "hybrid")
		)
			return;
		const pins =
			referenced.personalAccountReferences.get(providerId) ?? new Set();
		pins.add(typeof pin === "string" && pin ? pin : null);
		referenced.personalAccountReferences.set(providerId, pins);
	};
	const visited = new Set<string>();
	try {
		let appWave: Array<{
			id: string;
			slug: string;
			name: string;
			metadata: unknown;
		}> = await listAppReferenceMetadataByOrganization(db, orgId);
		while (appWave.length > 0) {
			const currentApps: typeof appWave = [];
			for (const app of appWave) {
				if (visited.has(app.slug) || visited.has(app.id)) continue;
				visited.add(app.slug);
				visited.add(app.id);
				currentApps.push(app);
			}
			if (currentApps.length === 0) break;

			const aggregateSlugs: string[] = [];
			// Entries that carry a stable `appId` follow it; only older entries
			// without one are followed by slug.
			const aggregateIds: string[] = [];
			for (const app of currentApps) {
				const recordReference = (id: unknown, source: "app" | "aggregate") => {
					if (typeof id !== "string" || !id) return;
					const refs = referenced.references.get(id) ?? [];
					refs.push({
						appId: app.id,
						appSlug: app.slug,
						appName: app.name,
						source,
					});
					referenced.references.set(id, refs);
				};
				const mcpConfig = (app.metadata as Record<string, unknown> | null)
					?.mcpConfig as Record<string, unknown> | undefined;
				const openApiSync = mcpConfig?.openApiSync as
					| Record<string, unknown>
					| undefined;
				recordReference(
					mcpConfig?.connectionProviderId ?? openApiSync?.connectionProviderId,
					"app",
				);
				recordPersonalReference(
					mcpConfig?.connectionProviderId ?? openApiSync?.connectionProviderId,
					mcpConfig?.connectionScope ?? openApiSync?.connectionScope,
					mcpConfig?.connectionInstanceId ?? openApiSync?.connectionInstanceId,
				);
				rememberReferencedProvider(
					referenced,
					mcpConfig?.connectionProviderId ?? openApiSync?.connectionProviderId,
					mcpConfig?.credentialProfile ?? openApiSync?.credentialProfile,
					mcpConfig?.connectionScopes ?? openApiSync?.authScopes,
				);
				const aggregateApps = mcpConfig?.aggregateApps as
					| Array<{
							slug?: string;
							appId?: string;
							connectionProviderId?: string;
							connectionScope?: string;
							connectionInstanceId?: string;
							connectionScopes?: string[];
							credentialProfile?: unknown;
					  }>
					| undefined;
				for (const entry of aggregateApps ?? []) {
					recordReference(entry.connectionProviderId, "aggregate");
					recordPersonalReference(
						entry.connectionProviderId ?? mcpConfig?.connectionProviderId,
						entry.connectionScope ?? mcpConfig?.connectionScope,
						entry.connectionInstanceId ?? mcpConfig?.connectionInstanceId,
					);
					rememberReferencedProvider(
						referenced,
						entry.connectionProviderId,
						entry.credentialProfile,
						entry.connectionScopes,
					);
					if (typeof entry.appId === "string" && entry.appId) {
						if (!visited.has(entry.appId)) aggregateIds.push(entry.appId);
					} else if (entry.slug && !visited.has(entry.slug)) {
						aggregateSlugs.push(entry.slug);
					}
				}
			}

			if (options.includeToolReferences !== false) {
				const tools = await listConnectionToolPoliciesByAppIds(
					db,
					currentApps.map((app) => app.id),
				);
				for (const tool of tools) {
					const app = currentApps.find(
						(candidate) => candidate.id === tool.appId,
					);
					if (!app) continue;
					const mcpConfig = (app.metadata as Record<string, unknown> | null)
						?.mcpConfig as Record<string, unknown> | undefined;
					const openApiSync = mcpConfig?.openApiSync as
						| Record<string, unknown>
						| undefined;
					const providerId =
						tool.authType === "connection"
							? tool.connectionId
							: tool.authType
								? undefined
								: (mcpConfig?.connectionProviderId ??
									openApiSync?.connectionProviderId);
					if (typeof providerId === "string" && providerId) {
						recordPersonalReference(
							providerId,
							tool.connectionScope ??
								mcpConfig?.connectionScope ??
								openApiSync?.connectionScope,
							tool.connectionInstanceId ??
								mcpConfig?.connectionInstanceId ??
								openApiSync?.connectionInstanceId,
						);
						if (tool.authType === "connection") {
							const refs = referenced.references.get(providerId) ?? [];
							if (!refs.some((r) => r.appId === app.id && r.source === "tool"))
								refs.push({
									appId: app.id,
									appSlug: app.slug,
									appName: app.name,
									source: "tool",
								});
							referenced.references.set(providerId, refs);
						}
						rememberReferencedProvider(referenced, providerId);
						const policy = parseToolPolicyMetadata(tool.meta);
						if (!policy?.riskTier) {
							referenced.toolCapabilitiesComplete.set(providerId, false);
							continue;
						}
						const capabilities =
							referenced.toolCapabilities.get(providerId) ?? [];
						if (
							!capabilities.some(
								(capability) => capability.id === `${app.id}:${tool.toolId}`,
							)
						)
							capabilities.push({
								id: `${app.id}:${tool.toolId}`,
								label: tool.title,
								riskTier: policy.riskTier,
							});
						referenced.toolCapabilities.set(providerId, capabilities);
						if (!referenced.toolCapabilitiesComplete.has(providerId))
							referenced.toolCapabilitiesComplete.set(providerId, true);
					}
				}
			}

			const slugRows = await listAppReferenceMetadataBySlugs(
				db,
				aggregateSlugs,
			);
			const idRows =
				aggregateIds.length > 0
					? await listAppReferenceMetadataByIds(db, aggregateIds)
					: [];
			// Follow an aggregate only into a source the organization may use, as
			// the aggregate preview does. Slugs repeat across organizations, so a
			// slug resolves to the organization's own app before an allowed one.
			const allowed = await getAggregateAllowedSourceOrganizationIds(
				db,
				orgId,
				[...slugRows, ...idRows].map((row) => row.organizationId),
			);
			const bySlug = new Map<string, (typeof slugRows)[number]>();
			for (const row of slugRows) {
				if (!allowed.has(row.organizationId)) continue;
				const current = bySlug.get(row.slug);
				if (!current || row.organizationId === orgId) bySlug.set(row.slug, row);
			}
			appWave = [
				...bySlug.values(),
				...idRows.filter((row) => allowed.has(row.organizationId)),
			];
		}
	} catch (error) {
		referenced.complete = false;
		console.warn(
			"[Connections] Failed to collect referenced provider ids (non-fatal)",
			{ exception: safeExceptionTopology(error) },
		);
	}
	return referenced;
}
