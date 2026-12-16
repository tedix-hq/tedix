import type {
	AggregateAppEntry,
	AggregatedMcpSurface,
} from "./aggregate-types";
import { aggregateAndPrefixToolsCached } from "./aggregate-tools-cached";

export function aggregateAndPrefixTools(
	entries: AggregateAppEntry[],
	env: CloudflareEnv,
	visited: Set<string> = new Set(),
	ctx?: ExecutionContext,
	// Root app slug (e.g. "tedix-unified") for cache-effectiveness telemetry, so
	// ae rows attribute hits/misses to a specific surface instead of inferring
	// from appCount.
	rootSlug?: string,
	activation?: { value: string; cacheable: boolean },
	cacheSnapshot = true,
	// Only a fully uncached traversal can produce policy provenance.
	capturePolicyMountPath = false,
	policyToolId?: string,
): Promise<AggregatedMcpSurface> {
	return aggregateAndPrefixToolsCached(
		entries,
		env,
		visited,
		ctx,
		rootSlug,
		activation,
		cacheSnapshot,
		false,
		capturePolicyMountPath,
		policyToolId,
	);
}
