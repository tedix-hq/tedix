import { GATEWAY_PLATFORM_MCP_NAMESPACES } from "@tedix/api-contract/utils/skill-manifest";
import {
	mergedPlatformNamespace,
	PLATFORM_ADMIN_NAMESPACE,
	routerRootNamespace,
} from "@tedix/api-contract/utils/platform-namespaces";
import {
	PLATFORM_OPERATOR_APP_SLUG,
	PLATFORM_OPERATOR_TOOL_DEFINITIONS,
} from "./platform-operator-tools";

export interface PlatformAggregateAppEntry {
	slug: string;
	/** Stable app id this entry links to; preferred over slug. */
	appId?: string;
	connectionLabel?: string;
	connectionProviderId?: string;
	connectionScope?: "tenant" | "user" | "hybrid";
	connectionScopes?: string[];
	forwardedQueryParams?: Record<string, string>;
	prefix?: string;
	readOnly?: boolean;
	organizationId?: string;
	endpointPrefixes?: string[];
	toolIds?: string[];
	/** The admin app inside a tenant gateway: its platform tools stay unmounted. */
	tenantMount?: boolean;
}

export const PLATFORM_OPERATOR_ADMIN_APP_SLUG = "tedix";

/**
 * Tedix OS is a tenant product surface, not a platform-admin capability. Every
 * tenant unified gateway must expose the same semantic Canvas verbs that its
 * browser instance uses. Derive the allowlist from the canonical definitions
 * so a newly-added OS verb cannot silently disappear from restricted tenant
 * aggregates.
 */
/**
 * Code Mode namespaces that the platform-operator admin app (`tedix`) resolves
 * to in the Code Mode surface.
 *
 * `resolveMcpToolNamespace` derives the namespace from the tool's
 * `config.endpoint` path prefix: the leading lowercase run of the router name,
 * then the product noun it merges into. For example:
 *   - `tedis/list`              → `tedis`
 *   - `workflows/listRuns`      → `skills`
 *   - `apps/list`               → `apps`
 *   - `appTools/list`           → `apps`
 *   - `descopeAih/listMcpServers` → `control`
 *   - `tediEmail/listAddressRequests` → `tedis`
 *
 * This set is used by `filterAggregateAppsForCodeNamespaces` so that a Code
 * Mode body calling e.g. `tedis.list_tedis(...)` or
 * `skills.list_workflow_runs(...)` causes the `tedix` aggregate entry to be
 * included — even though the entry's slug is `tedix`, not `tedis`.
 *
 * Computed once from PLATFORM_OPERATOR_TOOL_DEFINITIONS so it stays in sync
 * with the actual tool surface without manual maintenance.
 */
export const PLATFORM_OPERATOR_CODE_MODE_NAMESPACES: ReadonlySet<string> =
	computePlatformOperatorCodeModeNamespaces();

function computePlatformOperatorCodeModeNamespaces(): ReadonlySet<string> {
	const namespaces = new Set<string>();
	for (const def of PLATFORM_OPERATOR_TOOL_DEFINITIONS) {
		const endpointPrefix = def.endpoint.split("/")[0];
		if (endpointPrefix) {
			// The router root stays so a program that still uses a retired
			// namespace hydrates this app; the product noun is what discovery lists.
			const root = routerRootNamespace(endpointPrefix);
			namespaces.add(root);
			namespaces.add(mergedPlatformNamespace(root));
		}
	}
	for (const namespace of GATEWAY_PLATFORM_MCP_NAMESPACES) {
		namespaces.add(namespace);
	}
	namespaces.add(PLATFORM_ADMIN_NAMESPACE);
	return namespaces;
}

/**
 * Every unified gateway mounts the admin app. Only the platform operator's own
 * gateway mounts its platform-audience tools; in any other app the entry is
 * marked `tenantMount`, so its staff tools are left out.
 */
export function ensurePlatformOperatorAggregateApps<
	T extends PlatformAggregateAppEntry,
>(
	appSlug: string,
	entries: readonly T[],
): Array<
	| (T & Pick<PlatformAggregateAppEntry, "tenantMount">)
	| PlatformAggregateAppEntry
> {
	const tenantMount = appSlug !== PLATFORM_OPERATOR_APP_SLUG;
	const marked = entries.map((entry): T & { tenantMount?: boolean } =>
		tenantMount && entry.slug === PLATFORM_OPERATOR_ADMIN_APP_SLUG
			? { ...entry, tenantMount: true }
			: entry,
	);
	if (marked.some((entry) => entry.slug === PLATFORM_OPERATOR_ADMIN_APP_SLUG))
		return marked;
	if (tenantMount && !appSlug.endsWith("-unified")) return marked;
	return [
		{
			slug: PLATFORM_OPERATOR_ADMIN_APP_SLUG,
			...(tenantMount ? { tenantMount: true } : {}),
		},
		...marked,
	];
}
