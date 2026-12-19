import { isAggregateSourceVisited } from "./aggregate-internal-tools";
import { discoverAggregateEntry } from "./aggregate-discover";
import { mergeAggregateResults } from "./aggregate-merge";
import { prefetchAggregateEntries } from "./aggregate-prefetch";
import { prefixAggregateEntry } from "./aggregate-prefix";
import {
	reportAggregateSurface,
	storeAggregateDiscoveryShards,
} from "./aggregate-store";
import type {
	AggregateAppEntry,
	AggregatedMcpSurface,
} from "./aggregate-types";

export async function aggregateAndPrefixToolsUncached(
	entries: AggregateAppEntry[],
	env: CloudflareEnv,
	visited: Set<string> = new Set(),
	// "cold" = a real cold miss (L1+L2+L3 all missed); "revalidate" = a background
	// SWR refresh (which emits its own `revalidated` metric). Only "cold" emits the
	// `cold_rebuild` metric, so the cold-miss rate isn't inflated by revalidations.
	reason: "cold" | "revalidate" = "cold",
	rootSlug?: string,
	activationEpoch = "direct",
	cacheable = true,
	ctx?: ExecutionContext,
	retainNested = false,
	capturePolicyMountPath = false,
	policyToolId?: string,
	// False when this level's result is itself stored as a snapshot, so nested
	// graphs are rebuilt from source definitions without snapshots of their own.
	snapshotNested = true,
): Promise<AggregatedMcpSurface> {
	// Per-stage timing: aggregate hydration is the dominant Code Mode cold-start
	// cost (live D1/service-binding fan-out across the aggregate apps). Time each
	// upstream resolution and emit a `_cm:"aggregate"` summary at the top level so
	// slow cold inits are diagnosable from logs without guesswork (pairs with the
	// existing `_cm:"rpc"`/`_cm:"exec"` lines). Only the top frame (visited.size
	// === 0) logs; nested recursion contributes timings but stays quiet.
	const aggregateStart = Date.now();
	if (cacheable) {
		await prefetchAggregateEntries(entries, env, visited, activationEpoch, ctx);
	}
	const entryTimings: Array<{ slug: string; resolveMs: number }> = [];
	const results = await Promise.all(
		entries.map(async (entry) => {
			// Cycle guard: skip if this source is already on the resolution stack.
			if (isAggregateSourceVisited(visited, entry)) {
				console.warn(
					`[aggregate] Cycle detected: ${entry.appId ?? entry.slug} already in [${[...visited].join(", ")}], skipping`,
				);
				return { tools: [], resources: [], resourceTemplates: [], prompts: [] };
			}
			const resolved = await discoverAggregateEntry(
				entry,
				env,
				activationEpoch,
				cacheable,
				rootSlug,
				ctx,
				entryTimings,
			);
			if (!resolved) {
				return {
					tools: [],
					resources: [],
					resourceTemplates: [],
					prompts: [],
					degraded: true,
				};
			}
			return prefixAggregateEntry({
				entry,
				resolved,
				env,
				visited,
				reason,
				activationEpoch,
				cacheable,
				ctx,
				retainNested,
				capturePolicyMountPath,
				policyToolId,
				snapshotNested,
			});
		}),
	);
	// A fresh organization mount refreshes its compact discovery shard, so a
	// later namespace-free search can skip parsing this organization's graph.
	if (visited.size === 0 && cacheable && !capturePolicyMountPath) {
		storeAggregateDiscoveryShards(results, entries, env, activationEpoch, ctx);
	}
	const surface = mergeAggregateResults(results);
	if (visited.size === 0) {
		reportAggregateSurface(
			surface,
			entries,
			env,
			reason,
			rootSlug,
			aggregateStart,
			entryTimings,
		);
	}
	return surface;
}
