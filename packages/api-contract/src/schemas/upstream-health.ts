/**
 * Upstream MCP server health: what the gateway saw on recent calls.
 * Holds timestamps, durations and a short plain-words reason only; never
 * tool arguments, results, headers or upstream error text.
 */

import * as z from "zod";

/** Calls kept for the median latency. */
export const UPSTREAM_HEALTH_WINDOW = 50;

/** Stored on the app row. */
export interface UpstreamHealthRecord {
	lastSuccessAt?: string;
	lastErrorAt?: string;
	/** Plain-words reason chosen by the gateway, not copied from the server. */
	lastError?: string;
	/** Latencies in ms of the last calls, newest last, at most 50. */
	latenciesMs: number[];
	/** Whether the most recent call failed. */
	lastCallFailed: boolean;
}

export const UpstreamHealthSchema = z.object({
	state: z
		.enum(["healthy", "failing", "unknown"])
		.describe(
			"healthy: the last call worked; failing: the last call failed; unknown: no calls recorded yet.",
		),
	lastSuccessAt: z.string().nullable(),
	lastErrorAt: z.string().nullable(),
	lastError: z.string().nullable(),
	medianLatencyMs: z.number().int().nonnegative().nullable(),
	sampleCount: z.number().int().nonnegative(),
});
export type UpstreamHealth = z.infer<typeof UpstreamHealthSchema>;
