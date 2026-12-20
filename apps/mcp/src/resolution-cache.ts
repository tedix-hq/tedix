import { setBoundedCacheEntry } from "./lib/bounded-cache";
import {
	PRE_TOOL_DEADLINE_MS,
	PRE_TOOL_LIVE_GRANT_DEADLINE_MS,
	requestPhaseTimings,
} from "./mcp/phase-timings";
import {
	CACHE_TIER_BUDGET_MS,
	joinInFlightLoad,
	trackInFlightLoad,
	withStepBudget,
} from "./lib/step-budget";
import {
	contentFreeMcpException,
	createMcpLogger,
	mcpErrorCode,
	mcpFailureClass,
} from "./log";
import {
	APP_RESOLUTION_R2_HARD_TTL_MS,
	APP_RESOLUTION_TTL_MS,
	deleteAppResolutionSnapshots,
	readAppResolutionEpoch,
	readAppResolutionR2,
	writeAppResolutionEpochs,
	writeAppResolutionR2,
} from "./resolution-snapshot";
import type { ResolvedApp } from "./resolution-types";
import { isRetryableUpstreamError } from "./upstream";

const log = createMcpLogger("mcp.resolution");

interface CachedResolvedApp {
	value: ResolvedApp | null;
	expiresAt: number;
	epoch: string | null;
	/** When apps/api produced the value; bounds how long a stale copy may be served. */
	cachedAt: number;
	refreshAfter?: number;
}

interface ResolutionEpoch {
	// null is a confirmed missing marker. undefined cannot authorize cache use.
	epoch: string | null | undefined;
	expiresAt: number;
	refreshAt: number;
	readFailed?: boolean;
	/** The read in flight, so a request without a confirmed epoch can wait for it. */
	pending?: Promise<void>;
}

const APP_RESOLUTION_EPOCH_TTL_MS = 5_000;
/**
 * A request that finds no confirmed epoch waits this long for the read already in
 * flight rather than resolving the app live. Without it every cold isolate and
 * every host idle for five seconds paid a full apps/api round trip, which took
 * 20 s while apps/api was busy. A busy new isolate took up to 5.4 s for that
 * read (16 Dec 2026), and a cold apps/api lookup takes 8–14 s, so the wait stays
 * below a live lookup and never costs more than resolving live would.
 */
const APP_RESOLUTION_EPOCH_WAIT_MS = 6_000;
/**
 * No request waits on a background refresh, so give it one attempt that
 * outlasts a cold apps/api isolate. A retry after the 12 s request deadline
 * only started a second cold lookup and logged both as timeouts.
 */
const APP_RESOLUTION_REFRESH_TIMEOUT_MS = 25_000;
const APP_RESOLUTION_REFRESH_BACKOFF_MS = 15_000;
const APP_RESOLUTION_NEGATIVE_TTL_MS = 5_000;
const MAX_APP_RESOLUTION_CACHE_ENTRIES = 500;
const appResolutionCache = new Map<string, CachedResolvedApp>();
const appResolutionInFlight = new Map<string, Promise<ResolvedApp | null>>();
const resolutionEpochs = new Map<string, ResolutionEpoch>();

/**
 * Wedge-eviction bound for one shared resolver in `appResolutionInFlight`.
 *
 * Every await inside the resolver is budgeted (L2 read at
 * {@link CACHE_TIER_BUDGET_MS}; the live resolve inside `withUpstreamRetry` at
 * 2 × UPSTREAM_ATTEMPT_TIMEOUT_MS + 150ms ≈ 24.2s), so a resolver that has not
 * settled by 30s is wedged, not slow. A never-settling shared promise here
 * would serve the same silent hang to every request for the app until the
 * isolate recycles.
 */
const APP_RESOLUTION_WEDGE_EVICT_MS = 30_000;

async function refreshResolutionEpoch(
	bucket: R2Bucket,
	cacheKey: string,
	entry: ResolutionEpoch,
	startedAt: number,
): Promise<void> {
	let r2HeadersMs: number | undefined;
	// No request awaits this refresh, so it has no step budget. Its timer also
	// counts time the isolate spends on a CPU-heavy surface build in the same
	// request (15 Dec 2026). Past the budget, let the next request probe again
	// and report the read as slow; a late result still updates its own entry.
	let slow = false;
	const slowTimer = setTimeout(() => {
		slow = true;
		entry.refreshAt = 0;
		log.warn("App resolution epoch read is slow", {
			event: "cache_read.slow",
			step: "app_resolution_epoch_read",
			thresholdMs: CACHE_TIER_BUDGET_MS,
			r2HeadersMs,
			resourceKey: cacheKey,
		});
	}, CACHE_TIER_BUDGET_MS);
	try {
		const epoch = await readAppResolutionEpoch(bucket, cacheKey, () => {
			r2HeadersMs = Date.now() - startedAt;
		});
		// Update only this read's entry. A purge or replacement detaches it,
		// so a late R2 response cannot republish an obsolete epoch.
		entry.epoch = epoch;
		entry.expiresAt = startedAt + APP_RESOLUTION_EPOCH_TTL_MS;
		const recovered = entry.readFailed;
		entry.readFailed = false;
		if (recovered || slow || Math.random() < 0.1) {
			log.info("App resolution epoch read completed", {
				event: "cache_read.completed",
				step: "app_resolution_epoch_read",
				durationMs: Date.now() - startedAt,
				r2HeadersMs,
				outcome: "ok",
				reason: recovered ? "recovered" : slow ? "slow" : undefined,
			});
		}
	} catch (error) {
		if (resolutionEpochs.get(cacheKey) !== entry) return;
		// During an outage, resolve live and probe no faster than a normal
		// refresh. Report the first failure for this key until a read succeeds.
		entry.epoch = undefined;
		entry.refreshAt = Date.now() + APP_RESOLUTION_EPOCH_TTL_MS / 2;
		if (!entry.readFailed) {
			entry.readFailed = true;
			log.warn("App resolution epoch read failed", {
				event: "resolution.epoch_read_failed",
				outcome: "unavailable",
				resourceKey: cacheKey,
				r2HeadersMs,
				durationMs: Date.now() - startedAt,
				errorCode: mcpErrorCode(error),
				...mcpFailureClass(error),
			});
		}
	} finally {
		clearTimeout(slowTimer);
	}
}

function currentResolutionEpoch(
	env: CloudflareEnv,
	cacheKey: string,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): string | null | undefined {
	const bucket = env.AGGREGATE_CACHE;
	if (!bucket) return null;
	const now = Date.now();
	const cached = resolutionEpochs.get(cacheKey);
	const epoch = cached && cached.expiresAt > now ? cached.epoch : undefined;
	// Refresh halfway through the window on active hosts. Other requests
	// never join the read or extend the five-second deadline on a hit.
	if (ctx && (!cached || now >= cached.refreshAt)) {
		const entry: ResolutionEpoch = {
			epoch,
			expiresAt: cached?.expiresAt ?? 0,
			refreshAt: now + APP_RESOLUTION_EPOCH_TTL_MS / 2,
			readFailed: cached?.readFailed,
		};
		setBoundedCacheEntry(
			resolutionEpochs,
			cacheKey,
			entry,
			MAX_APP_RESOLUTION_CACHE_ENTRIES,
		);
		const pending = refreshResolutionEpoch(
			bucket,
			cacheKey,
			entry,
			now,
		).finally(() => {
			entry.pending = undefined;
		});
		entry.pending = pending;
		ctx.waitUntil(pending);
	}
	return epoch;
}

async function confirmedResolutionEpoch(
	env: CloudflareEnv,
	cacheKey: string,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<string | null | undefined> {
	const epoch = currentResolutionEpoch(env, cacheKey, ctx);
	if (epoch !== undefined) return epoch;
	const waited = resolutionEpochs.get(cacheKey);
	const pending = waited?.pending;
	if (!pending) return undefined;
	await withStepBudget(
		"app_resolution_epoch_wait",
		APP_RESOLUTION_EPOCH_WAIT_MS,
		pending,
		cacheKey,
	).catch(() => {});
	// A purge detaches the entry; a failed or late read leaves it unconfirmed.
	// The read just finished, so its epoch is current for this request even
	// when it took longer than the epoch TTL measured from its start.
	const entry = resolutionEpochs.get(cacheKey);
	return entry === waited ? entry.epoch : undefined;
}

/**
 * Remove the exact L1/L2 app-resolution entries affected by an app metadata
 * update. Discovery documents are cache-tagged separately, but their contents
 * are built from this resolution cache first; purging only Workers Cache left
 * OAuth metadata stale for up to the durable cache horizon.
 *
 * Drain local resolvers before clearing L1. The epoch also fences background
 * writes that finish after the L2 deletion, including in this isolate.
 */
export async function purgeAppResolutionCacheKeys(
	env: CloudflareEnv,
	cacheKeys: string[],
): Promise<{ localEntries: number; r2Deleted: number }> {
	const keys = [
		...new Set(
			cacheKeys.filter(
				(key) => key.startsWith("mcp-subdomain:") || key.startsWith("custom:"),
			),
		),
	];
	const epoch = crypto.randomUUID();
	if (keys.length > 0 && "AGGREGATE_CACHE" in env && env.AGGREGATE_CACHE) {
		// Publish the fence before deleting payloads. A resolver already running in
		// another isolate may write its old payload after deletion, but it cannot
		// write this new epoch and therefore can never make that payload readable.
		await writeAppResolutionEpochs(env.AGGREGATE_CACHE, keys, epoch);
	}
	// Detach any pre-purge refresh before waiting for older resolvers.
	for (const key of keys) {
		resolutionEpochs.delete(key);
		appResolutionInFlight.delete(`${key}\nepoch-unavailable`);
	}
	await Promise.allSettled(
		keys.flatMap((key) =>
			[...appResolutionInFlight.entries()]
				.filter(([loadKey]) => loadKey.startsWith(`${key}\n`))
				.map(([, inFlight]) => inFlight),
		),
	);

	let localEntries = 0;
	for (const key of keys) {
		if (appResolutionCache.delete(key)) localEntries += 1;
	}

	let r2Deleted = 0;
	if (keys.length > 0 && "AGGREGATE_CACHE" in env && env.AGGREGATE_CACHE) {
		await deleteAppResolutionSnapshots(env.AGGREGATE_CACHE, keys);
		r2Deleted = keys.length;
	}
	return { localEntries, r2Deleted };
}

function setCachedResolvedApp(
	key: string,
	value: ResolvedApp | null,
	epoch: string | null,
	cachedAt = Date.now(),
): void {
	const ttl = value ? APP_RESOLUTION_TTL_MS : APP_RESOLUTION_NEGATIVE_TTL_MS;
	setBoundedCacheEntry(
		appResolutionCache,
		key,
		{ value, expiresAt: cachedAt + ttl, epoch, cachedAt },
		MAX_APP_RESOLUTION_CACHE_ENTRIES,
	);
}

/**
 * apps/api is unreachable or too slow. A stale surface beats no surface:
 * without this the MCP handshake fails outright. Bounded by the hard TTL, and
 * cached only briefly so recovery is picked up quickly.
 */
async function serveStaleResolutionOrThrow(
	env: CloudflareEnv,
	cacheKey: string,
	epoch: string | null | undefined,
	error: unknown,
): Promise<ResolvedApp> {
	const fallback =
		epoch !== undefined
			? await readAppResolutionR2(env, cacheKey, epoch, {
					allowExpired: true,
				})
			: null;
	if (fallback) {
		log.warn("Serving stale app resolution", {
			event: "resolution.stale_fallback",
			error: contentFreeMcpException(error),
			outcome: "unavailable",
		});
		setBoundedCacheEntry(
			appResolutionCache,
			cacheKey,
			{
				value: fallback.value,
				expiresAt: Date.now() + APP_RESOLUTION_NEGATIVE_TTL_MS,
				epoch: epoch ?? null,
				cachedAt: fallback.cachedAt,
			},
			MAX_APP_RESOLUTION_CACHE_ENTRIES,
		);
		return fallback.value;
	}
	log.error("Failed to resolve app", {
		event: "resolution.app_lookup_failed",
		...mcpFailureClass(error),
		error: contentFreeMcpException(error),
		outcome: "unavailable",
	});
	throw error;
}

/** Read the last value for attribution without checking its TTL or epoch. */
export function peekCachedAppForAttribution(
	cacheKey: string,
): ResolvedApp | null {
	return appResolutionCache.get(cacheKey)?.value ?? null;
}

/** Invoke the live lookup only on a miss or refresh, sharing its retry budget. */
export async function resolveCachedApp(
	cacheKey: string,
	env: CloudflareEnv,
	ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
	runLive: (retry?: {
		timeoutMs: number;
		maxAttempts: number;
	}) => Promise<ResolvedApp | null>,
): Promise<ResolvedApp | null> {
	// A failed marker read permits a live lookup but cannot authorize cache use.
	const epoch = await confirmedResolutionEpoch(env, cacheKey, ctx);
	const canUseCache = epoch !== undefined;
	const loadKey = canUseCache
		? `${cacheKey}\nepoch:${epoch ?? "legacy"}`
		: `${cacheKey}\nepoch-unavailable`;
	const refreshKey = `${loadKey}\nrefresh`;
	const joinOptions = {
		step: "app_resolution_join",
		budgetMs: 8_000,
		resource: cacheKey,
	};

	const publish = (
		resolved: ResolvedApp | null,
		cachedAt: number,
		live: boolean,
	) => {
		if (
			canUseCache &&
			(!env.AGGREGATE_CACHE || resolutionEpochs.get(cacheKey)?.epoch === epoch)
		) {
			setCachedResolvedApp(cacheKey, resolved, epoch, cachedAt);
			// Only live, epoch-checked results may update the R2 snapshot.
			if (ctx && resolved && live) {
				ctx.waitUntil(
					writeAppResolutionR2(env, cacheKey, resolved, epoch, cachedAt, ctx),
				);
			}
		}
	};

	// A snapshot past its TTL but inside the hard TTL and still on the current
	// epoch is served while one shared live lookup replaces it, so no request
	// waits on apps/api for an app it already has. A purge rolls the epoch, which
	// ends the snapshot's use at once. The lookup waits until the request's own
	// checks have had first use of apps/api.
	const refreshInBackground = () => {
		const snapshot = appResolutionCache.get(cacheKey);
		if (
			!ctx ||
			!snapshot ||
			snapshot.epoch !== epoch ||
			Date.now() < (snapshot.refreshAfter ?? 0) ||
			appResolutionInFlight.has(refreshKey)
		)
			return;
		const refresh = new Promise((resolve) =>
			setTimeout(resolve, PRE_TOOL_DEADLINE_MS),
		)
			.then(() => {
				// A live grant can extend the deadline after we served the stale
				// app. Its check and this refresh can share one cold API isolate.
				const remaining = requestPhaseTimings(ctx).preToolBudgetMs();
				if (remaining !== undefined && remaining > 1)
					return new Promise<void>((resolve) => setTimeout(resolve, remaining));
			})
			.then(() =>
				runLive({
					timeoutMs: APP_RESOLUTION_REFRESH_TIMEOUT_MS,
					maxAttempts: 1,
				}),
			)
			.then(
				(resolved) => {
					publish(resolved, Date.now(), true);
					return resolved;
				},
				(error: unknown) => {
					// Keep serving this snapshot while the upstream recovers. The
					// cooldown ends with the entry on replacement, purge or hard TTL.
					if (isRetryableUpstreamError(error))
						snapshot.refreshAfter =
							Date.now() + APP_RESOLUTION_REFRESH_BACKOFF_MS;
					log.warn("App resolution refresh failed", {
						event: "resolution.refresh_failed",
						outcome: "unavailable",
						...mcpFailureClass(error),
						error: contentFreeMcpException(error),
					});
					return null;
				},
			);
		trackInFlightLoad(appResolutionInFlight, refreshKey, refresh, {
			step: "app_resolution_refresh",
			wedgeEvictMs:
				PRE_TOOL_LIVE_GRANT_DEADLINE_MS + APP_RESOLUTION_WEDGE_EVICT_MS,
			resource: cacheKey,
		});
		ctx.waitUntil(refresh);
	};

	const cached = appResolutionCache.get(cacheKey);
	if (canUseCache && cached) {
		if (cached.epoch === epoch) {
			if (Date.now() < cached.expiresAt) return cached.value;
			if (
				ctx &&
				cached.value &&
				Date.now() - cached.cachedAt < APP_RESOLUTION_R2_HARD_TTL_MS
			) {
				refreshInBackground();
				return cached.value;
			}
		}
		appResolutionCache.delete(cacheKey);
	}
	const pending = appResolutionInFlight.get(loadKey);
	if (pending) {
		return joinInFlightLoad(
			appResolutionInFlight,
			loadKey,
			pending,
			joinOptions,
		);
	}

	const resolver = (async (): Promise<ResolvedApp | null> => {
		try {
			// A snapshot inside the hard TTL is served even when stale, and
			// refreshed behind the request.
			const durable = canUseCache
				? await readAppResolutionR2(env, cacheKey, epoch)
				: null;
			if (durable && (!durable.stale || ctx)) {
				publish(durable.value, durable.cachedAt, false);
				if (durable.stale) refreshInBackground();
				return durable.value;
			}
			const resolved = await runLive();
			publish(resolved, Date.now(), true);
			return resolved;
		} catch (error) {
			return serveStaleResolutionOrThrow(env, cacheKey, epoch, error);
		}
	})();

	// Wedge eviction: if the resolver somehow never settles despite its inner
	// budgets, drop it from the dedupe map so the next request retries fresh
	// instead of joining a poisoned promise.
	trackInFlightLoad(appResolutionInFlight, loadKey, resolver, {
		step: "app_resolution_in_flight",
		wedgeEvictMs: APP_RESOLUTION_WEDGE_EVICT_MS,
		resource: cacheKey,
	});
	// The requests joining this load cannot keep its service-binding I/O alive.
	// Keep the originating request alive if its client disconnects.
	const result = joinInFlightLoad(appResolutionInFlight, loadKey, resolver, {
		...joinOptions,
		budgetMs: APP_RESOLUTION_WEDGE_EVICT_MS,
	});
	ctx?.waitUntil(result.catch(() => {}));
	return result;
}
