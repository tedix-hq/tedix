import { GATEWAY_PLATFORM_MCP_NAMESPACES } from "@tedix/api-contract/utils/skill-manifest";
import {
	mergedPlatformNamespace,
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
	return namespaces;
}

export function ensurePlatformOperatorAggregateApps<
	T extends PlatformAggregateAppEntry,
>(
	appSlug: string,
	entries: readonly T[],
): Array<T | PlatformAggregateAppEntry> {
	const adminAppIndex = entries.findIndex(
		(entry) => entry.slug === PLATFORM_OPERATOR_ADMIN_APP_SLUG,
	);
	if (adminAppIndex >= 0) return [...entries];
	if (appSlug !== PLATFORM_OPERATOR_APP_SLUG) {
		if (!appSlug.endsWith("-unified")) return [...entries];
		return [{ slug: PLATFORM_OPERATOR_ADMIN_APP_SLUG }, ...entries];
	}

	return [{ slug: PLATFORM_OPERATOR_ADMIN_APP_SLUG }, ...entries];
}
