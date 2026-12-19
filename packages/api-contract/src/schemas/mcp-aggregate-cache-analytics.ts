// Written to the same Analytics Engine dataset but isolated by blob1 =
// "aggregate_cache" so existing MCP queries (which filter blob1 to their event
// types) are unaffected. Lets us quantify cache hit-rate / cold-miss rate / SWR
// effectiveness on prod where Worker logs aren't tailable.
export const MCP_AGGREGATE_CACHE_BLOB_ORDER = [
	"eventType", // always "aggregate_cache"
	"cacheEvent", // l2_hit | l2_stale_revalidate | revalidated | cold_rebuild | entry_timeout
	"appSlug", // root app slug when known
	"slug", // the timed-out source app (entry_timeout) when applicable
] as const;
export const MCP_AGGREGATE_CACHE_DOUBLE_ORDER = [
	"totalMs", // cold-rebuild wall-clock (cold_rebuild) or revalidate duration
	"appCount",
	"toolCount",
	"degraded", // 1 if the rebuilt surface was degraded
] as const;
export interface McpAggregateCacheDataPointEvent {
	cacheEvent: string;
	appSlug?: string;
	slug?: string;
	totalMs?: number;
	appCount?: number;
	toolCount?: number;
	degraded?: boolean;
}

export function buildMcpAggregateCacheDataPoint(
	event: McpAggregateCacheDataPointEvent,
): { blobs: string[]; doubles: number[]; indexes: string[] } {
	return {
		blobs: [
			"aggregate_cache",
			event.cacheEvent,
			event.appSlug || "",
			event.slug || "",
		],
		doubles: [
			event.totalMs || 0,
			event.appCount || 0,
			event.toolCount || 0,
			event.degraded ? 1 : 0,
		],
		indexes: [event.cacheEvent],
	};
}
