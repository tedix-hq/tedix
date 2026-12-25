import type { AggregateAppEntry } from "./aggregate-types";

export const AGGREGATE_SURFACE_R2_PREFIX = "aggregate-surface/v1/";

export function aggregateL2RequestFromHash(cacheKeyHash: string): Request {
	return new Request(
		`https://aggregate-cache.mcp.tedix.internal/v1/${cacheKeyHash}`,
	);
}

/** Compact discovery shards, fenced by epoch. */
export const DISCOVERY_SHARD_PREFIX = "aggregate-discovery/v1/";
/**
 * Each mount's last written shard, independent of the epoch. A purge keeps
 * these so Connect serves the previous index while new shards rebuild.
 */
export const DISCOVERY_SHARD_LAST_PREFIX = "aggregate-discovery-last/v1/";

// Bump when aggregation changes the meaning or shape of a serialized surface.
// D1 tool-contract changes are fenced separately by the activation epoch.
const AGGREGATE_SNAPSHOT_FORMAT = "aggregate-surface-v6";

export function aggregateSurfaceCacheKey(
	entries: AggregateAppEntry[],
	formatFingerprint = AGGREGATE_SNAPSHOT_FORMAT,
	activationEpoch = "initial",
	visited?: ReadonlySet<string>,
): string {
	return JSON.stringify({
		formatFingerprint,
		activationEpoch,
		...(visited?.size ? { visited: [...visited].sort() } : {}),
		entries: entries.map((entry) => ({
			slug: entry.slug,
			...(entry.projection ? { projection: "contract-v2" } : {}),
			...(entry.tenantMount ? { tenantMount: true } : {}),
			// An id-linked entry resolves by id under its host's ownership rule, so
			// it must never share a snapshot with a slug-keyed entry of that name.
			appId: entry.appId ?? null,
			hostOrganizationId: entry.hostOrganizationId ?? null,
			...(entry.hostOrganizationSlug
				? { hostOrganizationSlug: entry.hostOrganizationSlug }
				: {}),
			organizationId: entry.organizationId ?? null,
			prefix: entry.prefix ?? null,
			organizationMount: entry.organizationMount ?? false,
			connectionLabel: entry.connectionLabel ?? null,
			cmsSite: entry.cmsSite ?? null,
			inheritedRoutingLabel: entry.inheritedRoutingLabel ?? null,
			tenantMcpBinding: entry.tenantMcpBinding ?? null,
			connectionProviderId: entry.connectionProviderId ?? null,
			connectionInstanceId: entry.connectionInstanceId ?? null,
			inheritedAccountDefault: entry.inheritedAccountDefault ?? false,
			connectionScope: entry.connectionScope ?? null,
			connectionScopes: entry.connectionScopes ?? null,
			endpointPrefixes: entry.endpointPrefixes ?? null,
			toolIds: entry.toolIds ?? null,
			readOnly: entry.readOnly ?? null,
			forwardedQueryParams: entry.forwardedQueryParams ?? null,
		})),
	});
}
