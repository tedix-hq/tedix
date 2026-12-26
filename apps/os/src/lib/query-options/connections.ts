import type { osApi } from "@/lib/api";
import { osQuery, type ClientInput } from "@/lib/os-query-options";

/**
 * The caller's own connections. Two surfaces read this — the Apps page panel
 * and Workspace context in Settings — and they previously cached the identical
 * request under two hand-written keys (`os-connections`, `os-user-connections`),
 * so each mount refetched the other's data and an invalidation of one left the
 * other stale. One generated key makes them the same cache entry.
 */
export const connectionsOverviewQueryOptions = (
	input: ClientInput<typeof osApi.connections.getConnectionsOverview>,
) =>
	osQuery.connections.getConnectionsOverview.queryOptions({
		input,
		retry: false,
	});

/** Every account the Connections page lists for one owner. */
export const connectionsPageInput = (scope: "organization" | "personal") =>
	({ scope, q: "", status: "all", limit: 100, offset: 0 }) as const;

export const mcpNetworkConfigQueryOptions = (organizationId: string) =>
	osQuery.mcpNetworkSecurity.getConfig.queryOptions({
		input: { organizationId },
		retry: false,
	});

/** The recorded accounts of installed apps, listed without checking any. */
export const installedAppConnectionsQueryOptions = (
	scope: "organization" | "personal",
) =>
	osQuery.connections.getConnectionsOverview.infiniteOptions({
		input: (offset: number) => ({
			scope,
			q: "",
			status: "all",
			accountChecks: "later",
			limit: 100,
			offset,
		}),
		initialPageParam: 0,
		getNextPageParam: (page, _pages, offset) =>
			page.hasMore ? offset + page.rows.length : undefined,
		retry: false,
	});

export const userConnectionsQueryOptions = () =>
	osQuery.connections.getUserConnections.queryOptions({ input: {} });

/**
 * The provider catalog behind connect affordances, read by /admin/connections
 * and the Apps page panel. One generated key so both surfaces share the fetch
 * and a connect/disconnect invalidation reaches each of them.
 */
export const connectionProvidersQueryOptions = () =>
	osQuery.connections.listProviders.queryOptions({ input: {} });

/** On-demand provider settings audit; a mutation because it calls upstream discovery. */
export const providerAuditMutationOptions = () =>
	osQuery.connections.auditProviderSettings.mutationOptions();

export const portableWebMcpConfigurationsQueryOptions = () =>
	osQuery.tedis.listPortableWebMcpConfigurations.queryOptions({});
