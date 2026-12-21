import { readAggregateActivationEpoch } from "./aggregate-activation-epoch";
import { emitAggregateCacheMetric } from "./aggregate-cache-metrics";
import { revalidateAggregate } from "./aggregate-revalidation";
import { foregroundResponseReady } from "./foreground-response";
import {
	aggregateSurfaceCache,
	aggregateSurfaceInFlight,
	touchAggregateSurface,
	rememberAggregateSurface,
} from "./aggregate-surface-cache";
import { aggregateSurfaceCacheKey } from "./aggregate-surface-cache-key";
import { readAggregateL2, writeAggregateL2 } from "./aggregate-surface-l2";
import { joinAggregateLoad } from "./aggregate-join-deadline";
import { readAggregateR2, writeAggregateR2 } from "./aggregate-surface-r2";
import { serializeAggregateSnapshot } from "./aggregate-surface-snapshot";
import { aggregateAndPrefixToolsUncached } from "./aggregate-tools-uncached";
import type {
	AggregateAppEntry,
	AggregatedMcpSurface,
} from "./aggregate-types";
import { trackInFlightLoad } from "./lib/step-budget";
import { contentFreeMcpException, createMcpLogger } from "./log";
import { isOrganizationMountNamespace } from "./mcp/aggregate-namespaces";

const log = createMcpLogger("mcp.router");

const AGGREGATE_LOAD_WEDGE_EVICT_MS = 45_000;

// Keys whose expired L1 copy is being refreshed, with the refresh start time.
const aggregateRefreshInFlight = new Map<string, number>();

/**
 * Refresh one expired L1 surface after this request's response. One refresh
 * per isolate at a time, like revalidation: each can hold a second graph. A
 * refresh that never settles stops blocking others after the wedge window.
 */
function refreshExpiredAggregateSurface(
	cacheKey: string,
	ctx: ExecutionContext,
	load: () => Promise<AggregatedMcpSurface>,
): void {
	const now = Date.now();
	for (const [key, startedAt] of aggregateRefreshInFlight)
		if (now - startedAt > AGGREGATE_LOAD_WEDGE_EVICT_MS)
			aggregateRefreshInFlight.delete(key);
	if (aggregateRefreshInFlight.size > 0) return;
	aggregateRefreshInFlight.set(cacheKey, now);
	ctx.waitUntil(
		(async () => {
			try {
				await foregroundResponseReady(ctx);
				await load();
			} catch (error) {
				log.warn("Aggregate surface refresh failed", {
					event: "aggregate.refresh_failed",
					outcome: "unavailable",
					error: contentFreeMcpException(error),
				});
			} finally {
				if (aggregateRefreshInFlight.get(cacheKey) === now)
					aggregateRefreshInFlight.delete(cacheKey);
			}
		})(),
	);
}

export async function aggregateAndPrefixToolsCached(
	entries: AggregateAppEntry[],
	env: CloudflareEnv,
	visited: Set<string> = new Set(),
	ctx?: ExecutionContext,
	rootSlug?: string,
	activation?: { value: string; cacheable: boolean },
	cacheSnapshot = true,
	// Set for nested graphs of a transient root; see rememberAggregateSurface.
	retainNested = false,
	capturePolicyMountPath = false,
	policyToolId?: string,
): Promise<AggregatedMcpSurface> {
	// Worker versions do not change D1 tool contracts. Reuse durable snapshots
	// across deploys; projection activation still fences changed tool schemas.
	const activationState =
		activation ?? (await readAggregateActivationEpoch(env, ctx));
	const activationEpoch = activationState.value;
	if (capturePolicyMountPath && activationState.cacheable)
		throw new Error("Policy mount provenance requires a fresh traversal");
	if (policyToolId && (!capturePolicyMountPath || activationState.cacheable))
		throw new Error(
			"Targeted policy lookup requires a fresh provenance traversal",
		);
	if (policyToolId) {
		const separator = policyToolId.indexOf("__");
		const prefix = policyToolId.slice(0, separator);
		entries =
			separator < 0
				? []
				: entries.filter(
						(entry) =>
							(entry.prefix ?? entry.slug) === prefix ||
							(entry.organizationMount &&
								isOrganizationMountNamespace(
									entry.prefix ?? entry.slug,
									prefix.replace(/[^a-zA-Z0-9_]/g, "_"),
								)),
					);
	}
	const cacheKey = aggregateSurfaceCacheKey(
		entries,
		undefined,
		activationEpoch,
		visited,
	);
	if (!activationState.cacheable) {
		return aggregateAndPrefixToolsUncached(
			entries,
			env,
			visited,
			"cold",
			rootSlug,
			activationEpoch,
			false,
			ctx,
			false,
			capturePolicyMountPath,
			policyToolId,
		);
	}
	const retain = visited.size === 0 || retainNested;
	// Transient index builders release nested schema graphs between organizations.
	const nestedRetained = retainNested && cacheSnapshot;
	// Consent-composed roots duplicate shared schemas across organizations when
	// serialized. Keep source-app caches and in-flight sharing, but do not retain
	// or deserialize the combined catalog in any snapshot tier.
	// An expired entry stays mapped as a reuse reference: when the durable tier
	// holds the same generation, the load reuses it instead of parsing the
	// snapshot. Writes prune expired entries; the row budget releases them
	// regardless.
	const cached =
		cacheSnapshot && retain ? aggregateSurfaceCache.get(cacheKey) : undefined;
	if (cached && cached.expiresAt > Date.now()) {
		touchAggregateSurface(cacheKey);
		return cached.result;
	}

	const startLoad = async (): Promise<AggregatedMcpSurface> => {
		// L2 (durable, cross-isolate) before the expensive live rebuild.
		const l2 = cacheSnapshot
			? await readAggregateL2(cacheKey, { reuse: cached, ctx })
			: null;
		if (l2) {
			rememberAggregateSurface(
				cacheKey,
				l2.surface,
				retain,
				l2.generation,
				l2.cachedAt,
			);
			if (l2.stale) {
				// Stale-while-revalidate: serve now, refresh in the background.
				const job = revalidateAggregate(
					cacheKey,
					entries,
					env,
					activationEpoch,
					rootSlug,
					visited,
					ctx,
					retain,
					nestedRetained,
				);
				if (ctx) ctx.waitUntil(job);
				else void job.catch(() => {});
			} else {
				console.log(JSON.stringify({ _cm: "aggregate", event: "l2_hit" }));
				emitAggregateCacheMetric(env, {
					cacheEvent: "l2_hit",
					appSlug: rootSlug,
				});
			}
			return l2.surface;
		}
		// L3 (durable, global across colos) before the expensive live rebuild.
		// Only root surfaces are persisted in R2 (see writeAggregateR2 below), so
		// nested `visited`-scoped keys skip R2 reads as well as writes.
		const l3 =
			cacheSnapshot && visited.size === 0
				? await readAggregateR2(env, cacheKey, {
						reuse: cached,
						promoteToL2: true,
						ctx,
					})
				: null;
		if (l3) {
			rememberAggregateSurface(
				cacheKey,
				l3.surface,
				retain,
				l3.generation,
				l3.cachedAt,
			);
			if (l3.stale) {
				const job = revalidateAggregate(
					cacheKey,
					entries,
					env,
					activationEpoch,
					rootSlug,
					visited,
					ctx,
					retain,
					nestedRetained,
					"r2_stale_revalidate",
				);
				if (ctx) ctx.waitUntil(job);
				else void job.catch(() => {});
			} else {
				console.log(JSON.stringify({ _cm: "aggregate", event: "r2_hit" }));
				emitAggregateCacheMetric(env, {
					cacheEvent: "r2_hit",
					appSlug: rootSlug,
				});
			}
			return l3.surface;
		}
		const result = await aggregateAndPrefixToolsUncached(
			entries,
			env,
			visited,
			"cold",
			rootSlug,
			activationEpoch,
			true,
			ctx,
			nestedRetained,
			false,
			undefined,
			!cacheSnapshot,
		);
		if (!cacheSnapshot) return result;
		if (!result.degraded) {
			const snapshot = serializeAggregateSnapshot(result);
			rememberAggregateSurface(
				cacheKey,
				result,
				retain,
				snapshot.generation,
				snapshot.cachedAt,
			);
			// Persist only the composed root in R2 to limit concurrent writes.
			const writes = Promise.all([
				writeAggregateL2(cacheKey, snapshot, ctx),
				visited.size === 0
					? writeAggregateR2(
							env,
							cacheKey,
							snapshot,
							rootSlug,
							result.tools.length,
							{ ctx },
						)
					: undefined,
			]);
			ctx?.waitUntil(writes);
			return result;
		}
		// Stale-beats-degraded: a degraded cold rebuild (upstream entries dropped —
		// typically the API service binding mid-deploy) silently served a toy
		// surface, so Code Mode namespaces "disappeared" ("skills is not defined").
		// Prefer any previously-known full surface from R2, however old, and let a
		// background revalidate replace it once upstreams recover. The degraded
		// build is served only when no full surface has ever been cached.
		const expired =
			visited.size === 0
				? await readAggregateR2(env, cacheKey, {
						allowExpired: true,
						ctx,
					})
				: null;
		if (expired) {
			console.warn(
				JSON.stringify({
					_cm: "aggregate",
					event: "degraded_stale_fallback",
					degradedToolCount: result.tools.length,
					staleToolCount: expired.surface.tools.length,
				}),
			);
			emitAggregateCacheMetric(env, {
				cacheEvent: "degraded_stale_fallback",
				appSlug: rootSlug,
				toolCount: expired.surface.tools.length,
			});
			rememberAggregateSurface(
				cacheKey,
				expired.surface,
				retain,
				expired.generation,
			);
			const job = revalidateAggregate(
				cacheKey,
				entries,
				env,
				activationEpoch,
				rootSlug,
				visited,
				ctx,
				retain,
				nestedRetained,
			);
			if (ctx) ctx.waitUntil(job);
			else void job.catch(() => {});
			return expired.surface;
		}
		return result;
	};

	// An expired copy within its stale ceiling is served at once while one
	// background load refreshes it after the response. In-flight loads are not
	// shared across requests, so every concurrent caller of an expired key
	// otherwise read and parsed its own snapshot, past the pre-tool deadline.
	if (cached && ctx && cached.servableUntil > Date.now()) {
		touchAggregateSurface(cacheKey);
		refreshExpiredAggregateSurface(cacheKey, ctx, startLoad);
		return cached.result;
	}

	const loadPromise = startLoad();

	// Wedge eviction: if the load somehow never settles despite every await
	// inside it being budgeted, drop it from the dedupe map so the next request
	// rebuilds fresh instead of joining a poisoned promise.
	trackInFlightLoad(aggregateSurfaceInFlight, cacheKey, loadPromise, {
		step: "aggregate_surface_in_flight",
		wedgeEvictMs: AGGREGATE_LOAD_WEDGE_EVICT_MS,
		resource: rootSlug,
	});
	return joinAggregateLoad(
		loadPromise,
		cacheKey,
		env,
		rootSlug,
		"cold",
		undefined,
		cacheSnapshot,
		visited.size > 0,
		ctx,
	);
}
