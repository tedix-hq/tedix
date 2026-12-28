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
