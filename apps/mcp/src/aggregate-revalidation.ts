import type {
	AggregateAppEntry,
	AggregatedMcpSurface,
} from "./aggregate-types";
import { emitAggregateCacheMetric } from "./aggregate-cache-metrics";
import {
	aggregateSurfaceCache,
	rememberAggregateSurface,
} from "./aggregate-surface-cache";
import {
	claimAggregateRevalidationLease,
	writeAggregateL2,
} from "./aggregate-surface-l2";
import { writeAggregateR2 } from "./aggregate-surface-r2";
import {
	aggregateSnapshotStream,
	serializeAggregateSnapshot,
} from "./aggregate-surface-snapshot";
import { aggregateAndPrefixToolsUncached } from "./aggregate-tools-uncached";
import { contentFreeMcpException, createMcpLogger } from "./log";

const log = createMcpLogger("mcp.router");

export const aggregateRevalidateInFlight = new Set<string>();
const requestRevalidations = new WeakMap<object, Set<string>>();
const foregroundResponses = new WeakMap<
	ExecutionContext,
	{ ready: Promise<void>; revalidationScheduled: boolean }
>();

export function aggregateForegroundReady(
	ctx: ExecutionContext,
): Promise<void> | undefined {
	return foregroundResponses.get(ctx)?.ready;
}

/** Give the response's tool hydration and cache reads priority over stale refreshes. */
export async function deferAggregateRevalidation(
	ctx: ExecutionContext,
	respond: () => Promise<Response>,
): Promise<Response> {
	const ready = Promise.withResolvers<void>();
	foregroundResponses.set(ctx, {
		ready: ready.promise,
		revalidationScheduled: false,
	});
	try {
		return await respond();
	} finally {
		foregroundResponses.delete(ctx);
		ready.resolve();
	}
}

// Background rebuild after a stale L2/L3 serve; refreshes L1 + L2 + L3. Single-
// flight per key; failures are swallowed (the stale entry remains until hard TTL).
export async function revalidateAggregate(
	cacheKey: string,
	entries: AggregateAppEntry[],
	env: CloudflareEnv,
	activationEpoch: string,
	rootSlug?: string,
	visited: Set<string> = new Set(),
	ctx?: ExecutionContext,
	retain = visited.size === 0,
	retainNested = false,
	cacheEvent:
		| "l2_stale_revalidate"
		| "r2_stale_revalidate" = "l2_stale_revalidate",
): Promise<void> {
	if (ctx) {
		const seen = requestRevalidations.get(ctx) ?? new Set<string>();
		if (seen.has(cacheKey)) return;
		seen.add(cacheKey);
		requestRevalidations.set(ctx, seen);
		const foreground = foregroundResponses.get(ctx);
		if (foreground) {
			if (foreground.revalidationScheduled) return;
			foreground.revalidationScheduled = true;
			await foreground.ready;
		}
	}
	// One background rebuild per isolate at a time. Each rebuild holds a fresh
	// graph plus its serialized snapshot beside the surfaces being served; on
	// 2026-10-27 one connect request started seven at once and crossed 128 MB.
	// Other stale keys keep serving their snapshot until a later request.
	if (aggregateRevalidateInFlight.size > 0) return;
	aggregateRevalidateInFlight.add(cacheKey);
	try {
		// Another isolate in this colo is already rebuilding this key.
		if (!(await claimAggregateRevalidationLease(cacheKey))) return;
		console.log(JSON.stringify({ _cm: "aggregate", event: cacheEvent }));
		emitAggregateCacheMetric(env, { cacheEvent, appSlug: rootSlug });
		const rebuilt = revalidatedSnapshot(
			cacheKey,
			await aggregateAndPrefixToolsUncached(
				entries,
				env,
				visited,
				"revalidate",
				rootSlug,
				activationEpoch,
				true,
				ctx,
				retainNested,
			),
		);
		if (rebuilt) {
			const { snapshot, unchanged, toolCount } = rebuilt;
			rememberAggregateSurface(
				cacheKey,
				rebuilt.surface,
				retain,
				snapshot.generation,
				snapshot.cachedAt,
			);
			const l2Write = writeAggregateL2(cacheKey, snapshot, ctx);
			// The freshness probe for unchanged snapshots was timing out
			// alongside L2 puts. Finish L2 before starting that probe.
			if (unchanged) await l2Write;
			await Promise.all([
				l2Write,
				visited.size === 0
					? writeAggregateR2(env, cacheKey, snapshot, rootSlug, toolCount, {
							ctx,
						})
					: undefined,
			]);
			console.log(JSON.stringify({ _cm: "aggregate", event: "revalidated" }));
			emitAggregateCacheMetric(env, {
				cacheEvent: "revalidated",
				appSlug: rootSlug,
				toolCount,
			});
		}
	} catch (error) {
		log.warn("Aggregate background revalidation failed", {
			event: "aggregate.revalidation_failed",
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
	} finally {
		aggregateRevalidateInFlight.delete(cacheKey);
	}
}

// An unchanged rebuild keeps the object this isolate already serves, so
// revision-owned catalog projections stay valid, and its writes stream from
// that object so the rebuilt graph can be released before they run.
function revalidatedSnapshot(cacheKey: string, fresh: AggregatedMcpSurface) {
	if (fresh.degraded) return null;
	const snapshot = serializeAggregateSnapshot(fresh);
	const current = aggregateSurfaceCache.get(cacheKey);
	const unchanged = current?.generation === snapshot.generation;
	const surface = unchanged ? current.result : fresh;
	return {
		surface,
		snapshot: unchanged
			? { ...snapshot, body: () => aggregateSnapshotStream(surface) }
			: snapshot,
		unchanged,
		toolCount: fresh.tools.length,
	};
}
