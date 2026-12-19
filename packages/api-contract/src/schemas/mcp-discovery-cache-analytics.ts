// Written by the tedi runtime to RUNTIME_ANALYTICS. The endpoint has already
// been stripped of query/fragment data by mcp-client-core; credentials and the
// request-header identity digest never cross the callback boundary.
export interface McpDiscoveryCacheAnalyticsDataPointEvent {
	outcome: "hit" | "miss";
	endpoint: string;
	modern: boolean;
	ttlMs: number;
	digest?: string;
	organizationId?: string;
	tediId?: string;
}

export function buildMcpDiscoveryCacheAnalyticsDataPoint(
	event: McpDiscoveryCacheAnalyticsDataPointEvent,
): { blobs: string[]; doubles: number[]; indexes: string[] } {
	let endpoint = "invalid-mcp-endpoint";
	try {
		const parsed = new URL(event.endpoint);
		endpoint = `${parsed.origin}${parsed.pathname}`;
	} catch {
		// Preserve a bounded non-sensitive sentinel instead of the raw input.
	}
	return {
		blobs: [
			"mcp_discovery_cache",
			event.outcome,
			endpoint,
			event.modern ? "modern" : "legacy",
			event.digest || "",
			event.organizationId || "",
			event.tediId || "",
		],
		doubles: [Math.max(0, event.ttlMs)],
		indexes: [event.organizationId || event.tediId || "unknown"],
	};
}
