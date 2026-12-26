import { internalToolCache } from "./aggregate-internal-tool-cache";
import type { AggregatedMcpSurface } from "./aggregate-types";

export type AggregateSurfaceCacheEntry = {
	result: AggregatedMcpSurface;
	expiresAt: number;
	/**
	 * Past `expiresAt` and before this, the isolate serves the entry while one
	 * background load refreshes it. Bounded by the snapshot's age, as L2 is.
	 */
	servableUntil: number;
	/** Content hash of the serialized snapshot this object was built from. */
	generation?: string;
};
// Counts retained tool rows on every mutation so the budget check stays O(1);
// summing the map per release multiplied the eviction cost by every entry.
class RetainedRowsSurfaceCache extends Map<string, AggregateSurfaceCacheEntry> {
	retainedRows = 0;
	override set(key: string, entry: AggregateSurfaceCacheEntry): this {
		this.retainedRows -= this.get(key)?.result.tools.length ?? 0;
		this.retainedRows += entry.result.tools.length;
		return super.set(key, entry);
	}
	override delete(key: string): boolean {
		this.retainedRows -= this.get(key)?.result.tools.length ?? 0;
		return super.delete(key);
	}
	override clear(): void {
		this.retainedRows = 0;
		super.clear();
	}
}
export const aggregateSurfaceCache = new RetainedRowsSurfaceCache();
// Surfaces retain complete parsed schemas. Bound isolate retention under
// arbitrary namespace subsets and activation epochs; L2/R2 remain available.
// Entry counts do not bound heap: ten retained organization graphs measured
// 80-84 MB (about 5 KB per tool row with schemas) and left a 128 MB isolate no
// room for the request that followed (`exceededMemory`, 6-7 Nov 2026). Rows
// are the proxy a test can count; the budget keeps retained graphs near 30 MB
// and releases the least recently used graph first.
export const MAX_AGGREGATE_SURFACE_RETAINED_ROWS = 6_000;
export const AGGREGATE_SURFACE_CACHE_TTL_MS = 120_000;
export const AGGREGATE_L2_HARD_TTL_MS = 600_000; // serve-stale ceiling (10 min)

/** Release entries past their stale ceiling, including keys never read again. */
function pruneAggregateSurfaceCache(now = Date.now()): void {
	for (const [key, entry] of aggregateSurfaceCache) {
		if (Math.max(entry.expiresAt, entry.servableUntil) <= now)
			aggregateSurfaceCache.delete(key);
	}
}

/**
 * Retain a surface in L1. Nested graphs under a cached root are not retained:
 * the root already holds their tools. Transient index builders also release
 * nested graphs, so visiting organizations cannot retain the whole selection.
 * `cachedAt` is when the snapshot was built; an expired entry stays servable
 * until the L2 hard TTL from then, so no copy is served older than L2 allows.
 */
export function rememberAggregateSurface(
	cacheKey: string,
	result: AggregatedMcpSurface,
	retain: boolean,
	generation?: string,
	cachedAt?: number,
) {
	if (!retain) return;
	pruneAggregateSurfaceCache();
	// Delete first so a rewritten key lands in the newest (most recently used)
	// position.
	aggregateSurfaceCache.delete(cacheKey);
	if (result.tools.length > MAX_AGGREGATE_SURFACE_RETAINED_ROWS) return;
	const expiresAt = Date.now() + AGGREGATE_SURFACE_CACHE_TTL_MS;
	aggregateSurfaceCache.set(cacheKey, {
		result,
		expiresAt,
		servableUntil:
			cachedAt === undefined ? expiresAt : cachedAt + AGGREGATE_L2_HARD_TTL_MS,
		...(generation ? { generation } : {}),
	});
	// Newest last: release least recently used graphs until the row budget holds.
	for (const key of aggregateSurfaceCache.keys()) {
		if (aggregateSurfaceRetainedRows() <= MAX_AGGREGATE_SURFACE_RETAINED_ROWS)
			break;
		aggregateSurfaceCache.delete(key);
	}
}

/** Tool rows held by every retained surface in this isolate. */
export function aggregateSurfaceRetainedRows(): number {
	return aggregateSurfaceCache.retainedRows;
}

/** Shard-backed requests fetch individual definitions and need no full schema graphs. */
export function releaseAggregateSchemaCaches(
	reason: "evict" | "discard" = "evict",
): void {
	aggregateSurfaceCache.clear();
	for (const entry of internalToolCache.values()) entry.releaseWrite?.(reason);
	internalToolCache.clear();
}

/** Mark an L1 entry as recently used so the row budget releases others first. */
export function touchAggregateSurface(cacheKey: string): void {
	const entry = aggregateSurfaceCache.get(cacheKey);
	if (!entry) return;
	aggregateSurfaceCache.delete(cacheKey);
	aggregateSurfaceCache.set(cacheKey, entry);
}

/** Drop an expired L1 entry unless a newer one already replaced it. */
export function releaseReusedSurface(
	cacheKey: string,
	reuse: AggregateSurfaceCacheEntry | undefined,
): (() => void) | undefined {
	if (!reuse) return undefined;
	return () => {
		if (aggregateSurfaceCache.get(cacheKey) === reuse)
			aggregateSurfaceCache.delete(cacheKey);
	};
}
