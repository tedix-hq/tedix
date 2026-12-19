import { resolveUpstreamToolsInternally } from "./aggregate-internal-tools";
import { emitAggregateCacheMetric } from "./aggregate-cache-metrics";
import type { AggregateAppEntry } from "./aggregate-types";
import { StepBudgetExceededError } from "./lib/step-budget";

// Degrade-on-flap: cap how long a single aggregate app's upstream resolution may
// hold the whole surface. A healthy cold init resolves every app in a few
// seconds (slowest ~4.5s, see `_cm:"aggregate"` logs); under the documented
// remote-binding flap a stuck app quantizes at n×~48s and would otherwise block
// the entire `Promise.all`. When an entry exceeds this, it is dropped as a
// degraded partial (surface returns with the healthy apps + `degraded:true`)
// instead of stalling discovery to the ~100s edge 524.
const AGGREGATE_ENTRY_TIMEOUT_MS = 12_000;

export async function discoverAggregateEntry(
	entry: AggregateAppEntry,
	env: CloudflareEnv,
	activationEpoch: string,
	cacheable: boolean,
	rootSlug: string | undefined,
	ctx: ExecutionContext | undefined,
	entryTimings: Array<{ slug: string; resolveMs: number }>,
) {
	const resolveStart = Date.now();
	// Soft per-entry timeout: race the upstream resolve against a deadline
	// that yields `null`. A timed-out (flapping) app is dropped as a degraded
	// partial via the existing resolutionFailed path below, so it cannot hold
	// the whole `Promise.all` open.
	let entryTimer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			resolveUpstreamToolsInternally(
				entry,
				env,
				{
					endpointPrefixes: entry.endpointPrefixes,
					toolIds: entry.toolIds,
					...(entry.projection ? { projection: entry.projection } : {}),
				},
				activationEpoch,
				cacheable,
				ctx,
			).catch((error: unknown) => {
				// Joiners time out before the owner's resolve budget. Degrade this
				// entry just like the soft deadline instead of aborting discovery.
				if (error instanceof StepBudgetExceededError) return null;
				throw error;
			}),
			new Promise<null>((resolveTimeout) => {
				entryTimer = setTimeout(() => {
					console.warn(
						JSON.stringify({
							_cm: "aggregate",
							event: "entry_timeout",
							slug: entry.slug,
							timeoutMs: AGGREGATE_ENTRY_TIMEOUT_MS,
						}),
					);
					emitAggregateCacheMetric(env, {
						cacheEvent: "entry_timeout",
						appSlug: rootSlug,
						slug: entry.slug,
						totalMs: AGGREGATE_ENTRY_TIMEOUT_MS,
					});
					resolveTimeout(null);
				}, AGGREGATE_ENTRY_TIMEOUT_MS);
			}),
		]);
	} finally {
		clearTimeout(entryTimer);
		entryTimings.push({
			slug: entry.slug,
			resolveMs: Date.now() - resolveStart,
		});
	}
}
