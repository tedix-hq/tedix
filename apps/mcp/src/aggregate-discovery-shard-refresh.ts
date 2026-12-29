import {
	discoveryShardR2Key,
	pendingDiscoveryShardWrites,
} from "./aggregate-discovery-shard-storage";
import type { AggregateAppEntry } from "./aggregate-types";
import { retryAbandonedLoad } from "./lib/request-owned-load";
import { contentFreeMcpException, createMcpLogger } from "./log";

const log = createMcpLogger("mcp.router");

/** One rebuild call per isolate at a time; one per shard key in flight. */
let shardRefreshes: Promise<unknown> = Promise.resolve();
const discoveryShardRefreshInFlight = new Map<
	string,
	{ expiresAt: number; run: Promise<unknown> }
>();
const REFRESH_WEDGE_MS = 60_000;

function isRefreshPending(key: string): boolean {
	const entry = discoveryShardRefreshInFlight.get(key);
	if (!entry) return false;
	if (entry.expiresAt > Date.now()) return true;
	discoveryShardRefreshInFlight.delete(key);
	return false;
}

export function isDiscoveryShardRefreshing(
	entry: AggregateAppEntry,
	activationEpoch: string,
): boolean {
	return isRefreshPending(discoveryShardR2Key(entry, activationEpoch));
}

export type DiscoveryShardRebuild = {
	entries: AggregateAppEntry[];
	activationEpoch: string;
	rootSlug: string;
};

type DiscoveryShardRebuilder = {
	rebuild(input: DiscoveryShardRebuild): Promise<unknown>;
};

/**
 * Hydrates each mount in turn, so its shard is rewritten
 * (`compileDiscoveryShard` runs inside the uncached build), and releases one
 * graph before loading the next. A failure only leaves that mount's previous
 * shard in place.
 */
export async function rebuildDiscoveryShards(
	entries: AggregateAppEntry[],
	hydrate: (entry: AggregateAppEntry) => Promise<unknown>,
): Promise<void> {
	for (const entry of entries) {
		try {
			await hydrate(entry);
			await pendingDiscoveryShardWrites();
		} catch (error) {
			log.warn("Discovery shard refresh failed", {
				event: "aggregate.discovery_shard_refresh_failed",
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			});
		}
	}
}

/**
 * Rebuilds shards outside the serving invocation. Waiting on a rebuild in the
 * serving request's waitUntil still bills its CPU to that request: Connect
 * calls that compiled ten shards after the response used 5,098-8,091 ms of
 * Worker CPU against 0-27 ms to build their server (14 Dec 2026). The serving
 * request instead calls `DiscoveryShardRebuildEntrypoint` through its
 * `ctx.exports` loopback binding, a separate invocation with its own CPU,
 * and only waits on that call. One call per request carries every mount, so
 * the trace's invocation count stays small.
 */
export function refreshDiscoveryShards(
	input: DiscoveryShardRebuild,
	ctx: Pick<ExecutionContext, "waitUntil"> & { exports?: unknown },
	hydrateInProcess: (entry: AggregateAppEntry) => Promise<unknown>,
	foregroundReady?: Promise<void>,
): Promise<unknown> | undefined {
	const keys = new Map<AggregateAppEntry, string>();
	for (const entry of input.entries) {
		const key = discoveryShardR2Key(entry, input.activationEpoch);
		if (isRefreshPending(key)) {
			if (input.entries.length === 1 && !foregroundReady) {
				const pending = discoveryShardRefreshInFlight.get(key)!;
				return retryAbandonedLoad(
					() => pending.run,
					async () => {
						if (discoveryShardRefreshInFlight.get(key) === pending)
							discoveryShardRefreshInFlight.delete(key);
						return refreshDiscoveryShards(input, ctx, hydrateInProcess);
					},
				);
			}
			continue;
		}
		keys.set(entry, key);
	}
	if (keys.size === 0) return;
	const entries = [...keys.keys()];
	const rebuilder = (
		ctx.exports as
			| { DiscoveryShardRebuildEntrypoint?: DiscoveryShardRebuilder }
			| undefined
	)?.DiscoveryShardRebuildEntrypoint;
	console.log(
		JSON.stringify({
			_cm: "aggregate",
			event: "discovery_shard_rebuild_requested",
			entryCount: entries.length,
			separateInvocation: Boolean(rebuilder),
		}),
	);
	// Even a separate invocation needs a binding call from this request.
	// A cold request with no readable index starts one mount immediately.
	const run = Promise.resolve(foregroundReady)
		.then(() => {
			const previous = shardRefreshes;
			const rebuild = retryAbandonedLoad(
				() => previous,
				async () => {},
			).then(() =>
				rebuilder
					? rebuilder.rebuild({ ...input, entries })
					: rebuildDiscoveryShards(entries, hydrateInProcess),
			);
			shardRefreshes = rebuild.catch(() => {});
			return rebuild;
		})
		.catch((error: unknown) => {
			log.warn("Discovery shard rebuild failed", {
				event: "aggregate.discovery_shard_rebuild_failed",
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			});
		})
		.finally(() => {
			for (const key of keys.values()) {
				if (discoveryShardRefreshInFlight.get(key) === reservation)
					discoveryShardRefreshInFlight.delete(key);
			}
		});
	const reservation = { expiresAt: Date.now() + REFRESH_WEDGE_MS, run };
	for (const key of keys.values())
		discoveryShardRefreshInFlight.set(key, reservation);
	ctx.waitUntil(run);
	return run;
}
