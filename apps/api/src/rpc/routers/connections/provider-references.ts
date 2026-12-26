import * as z from "zod";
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
import {
	type ReferencedProviders,
	rememberReferencedProvider,
} from "./provider-credential-profiles";

const CredentialScopeSchema = z.enum(["tenant", "user", "hybrid"]);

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
		personalOnlyApps: new Map(),
		accountScopes: new Map(),
		ids: new Set(),
		credentialProfiles: new Map(),
		connectionScopes: new Map(),
		toolCapabilities: new Map(),
		toolCapabilitiesComplete: new Map(),
	};
	const recordPersonalReference = (
		appId: string,
		providerId: unknown,
		scope: unknown,
		pin: unknown,
	) => {
		if (
			typeof providerId !== "string" ||
			(scope !== "user" && scope !== "hybrid")
		)
			return;
		const account = typeof pin === "string" && pin ? pin : null;
		const pins =
			referenced.personalAccountReferences.get(providerId) ?? new Set();
		pins.add(account);
		referenced.personalAccountReferences.set(providerId, pins);
		if (scope !== "user") return;
		const apps = referenced.personalOnlyApps.get(providerId) ?? new Map();
		apps.set(appId, (apps.get(appId) ?? new Set()).add(account));
		referenced.personalOnlyApps.set(providerId, apps);
	};
	const recordAccountScope = (
		appId: string,
		providerId: unknown,
		value: unknown,
	) => {
		const scope = CredentialScopeSchema.safeParse(value);
		if (typeof providerId !== "string" || !providerId || !scope.success) return;
		const apps = referenced.accountScopes.get(providerId) ?? new Map();
		apps.set(appId, (apps.get(appId) ?? new Set()).add(scope.data));
		referenced.accountScopes.set(providerId, apps);
	};
	const visitedAppIds = new Set<string>();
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
				if (visitedAppIds.has(app.id)) continue;
				visitedAppIds.add(app.id);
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
					app.id,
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
						app.id,
						entry.connectionProviderId ?? mcpConfig?.connectionProviderId,
						entry.connectionScope ?? mcpConfig?.connectionScope,
						entry.connectionInstanceId ?? mcpConfig?.connectionInstanceId,
					);
					recordAccountScope(
						app.id,
						entry.connectionProviderId ?? mcpConfig?.connectionProviderId,
						entry.connectionScope ?? mcpConfig?.connectionScope,
					);
					rememberReferencedProvider(
						referenced,
						entry.connectionProviderId,
						entry.credentialProfile,
						entry.connectionScopes,
					);
					if (typeof entry.appId === "string" && entry.appId) {
						if (!visitedAppIds.has(entry.appId)) aggregateIds.push(entry.appId);
					} else if (entry.slug) {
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
							app.id,
							providerId,
							tool.connectionScope ??
								mcpConfig?.connectionScope ??
								openApiSync?.connectionScope,
							tool.connectionInstanceId ??
								mcpConfig?.connectionInstanceId ??
								openApiSync?.connectionInstanceId,
						);
						recordAccountScope(
							app.id,
							providerId,
							tool.connectionScope ??
								mcpConfig?.connectionScope ??
								openApiSync?.connectionScope ??
								"tenant",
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

			// An app's own setting counts only when nothing in it says otherwise.
			for (const app of currentApps) {
				const mcpConfig = (app.metadata as Record<string, unknown> | null)
					?.mcpConfig as Record<string, unknown> | undefined;
				const openApiSync = mcpConfig?.openApiSync as
					| Record<string, unknown>
					| undefined;
				const providerId =
					mcpConfig?.connectionProviderId ?? openApiSync?.connectionProviderId;
				if (
					typeof providerId === "string" &&
					!referenced.accountScopes.get(providerId)?.has(app.id)
				)
					recordAccountScope(
						app.id,
						providerId,
						mcpConfig?.connectionScope ??
							openApiSync?.connectionScope ??
							"tenant",
					);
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
