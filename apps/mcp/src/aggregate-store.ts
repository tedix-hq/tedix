import { compileDiscoveryShard } from "./aggregate-discovery-shard-storage";
import { emitAggregateCacheMetric } from "./aggregate-surface-cache";
import type {
	AggregateAppEntry,
	AggregatedMcpSurface,
} from "./aggregate-types";

export function storeAggregateDiscoveryShards(
	results: AggregatedMcpSurface[],
	entries: AggregateAppEntry[],
	env: CloudflareEnv,
	activationEpoch: string,
	ctx: ExecutionContext | undefined,
) {
	results.forEach((result, index) => {
		const entry = entries[index]!;
		const source = (result as { shardSource?: object }).shardSource;
		if (!entry.organizationMount || !source || result.degraded) return;
		compileDiscoveryShard(
			env,
			entry,
			activationEpoch,
			source,
			{
				tools: result.tools,
				toolScopes:
					(result as { toolScopes?: Record<string, string[]> }).toolScopes ??
					{},
			},
			ctx,
		);
	});
}

export function reportAggregateSurface(
	surface: AggregatedMcpSurface,
	entries: AggregateAppEntry[],
	env: CloudflareEnv,
	reason: "cold" | "revalidate",
	rootSlug: string | undefined,
	aggregateStart: number,
	entryTimings: Array<{ slug: string; resolveMs: number }>,
) {
	const slowest = [...entryTimings]
		.sort((a, b) => b.resolveMs - a.resolveMs)
		.slice(0, 5);
	const totalMs = Date.now() - aggregateStart;
	console.log(
		JSON.stringify({
			_cm: "aggregate",
			totalMs,
			appCount: entries.length,
			toolCount: surface.tools.length,
			resourceCount: surface.resources.length,
			degraded: surface.degraded,
			slowestResolves: slowest,
		}),
	);
	// cold_rebuild = a full live fan-out from a true cold miss (L1+L2+L3 all
	// missed). Background revalidations (reason "revalidate") also run this
	// summary but emit `revalidated` instead, so they must not count as cold
	// misses — otherwise the cold-miss rate is inflated by SWR refreshes.
	if (reason === "cold") {
		emitAggregateCacheMetric(env, {
			cacheEvent: "cold_rebuild",
			appSlug: rootSlug,
			totalMs,
			appCount: entries.length,
			toolCount: surface.tools.length,
			degraded: surface.degraded,
		});
	}
}
