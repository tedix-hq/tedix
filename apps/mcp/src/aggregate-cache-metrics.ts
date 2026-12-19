import {
	buildMcpAggregateCacheDataPoint,
	type McpAggregateCacheDataPointEvent,
} from "@tedix/api-contract/schemas/mcp-aggregate-cache-analytics";
import { createTelemetryWriter } from "@tedix/worker-kit/telemetry";

// Emit a cache-effectiveness datapoint to Analytics Engine (isolated by blob1
// = "aggregate_cache") so hit-rate / cold-miss / SWR effectiveness is queryable
// on prod, where Worker logs aren't tailable. Fully fail-safe: telemetry never
// breaks a request.
const writeAggregateTelemetry = createTelemetryWriter(
	"mcp.aggregate.analytics",
);

export function emitAggregateCacheMetric(
	env: CloudflareEnv,
	event: McpAggregateCacheDataPointEvent,
): void {
	writeAggregateTelemetry(() =>
		env.ANALYTICS?.writeDataPoint(buildMcpAggregateCacheDataPoint(event)),
	);
}
