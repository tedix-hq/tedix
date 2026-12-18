/**
 * MCP Worker — App resolution and caching
 */

import type { AppMetadata } from "@tedix/api-contract/schemas/app";
import type { AppTool } from "@tedix/api-contract/schemas/app-tools";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { HostnameInfo } from "./hostname";
import { getApiClient } from "./lib/api-client";
import { setBoundedCacheEntry } from "./lib/bounded-cache";
import {
	contentFreeMcpException,
	createMcpLogger,
	mcpErrorCode,
	mcpFailureClass,
} from "./log";
import {
	CACHE_TIER_BUDGET_MS,
	StepBudgetExceededError,
	joinInFlightLoad,
	runCacheWrite,
	trackInFlightLoad,
	withStepBudget,
} from "./lib/step-budget";
import type {
	CatalogMcpMetadata,
	CatalogMcpResource,
	CatalogMcpResourceTemplate,
	CatalogMcpPrompt,
} from "./mcp/server-context";
import { withUpstreamRetry } from "./upstream";

const log = createMcpLogger("mcp.resolution");

// =============================================================================
// APP DATA TYPES
// =============================================================================

/**
 * Resolved app data from API
 */
export interface AppData {
	id: string;
	name: string;
	slug: string;
	domain: string | null;
	organizationId?: string;
	description?: string | null;
	logoUrl?: string | null;
	customMcpDomain?: string | null;
	openaiAppId?: string | null;
	appStoreStatus?: string | null;
	discoveryStatus?: string | null;
	visibility?: "public" | "private" | "disabled" | null;
	openaiChallengeToken?: string | null;
	metadata?: AppMetadata | null;
}

// =============================================================================
// APP RESOLUTION
// =============================================================================

export interface ResolvedApp {
	app: AppData;
	metadata: AppMetadata | null;
	tools: AppTool[];
	catalogMcp?: CatalogMcpMetadata | null;
	catalogResources?: CatalogMcpResource[];
	catalogResourceTemplates?: CatalogMcpResourceTemplate[];
	catalogPrompts?: CatalogMcpPrompt[];
}

interface CachedResolvedApp {
	value: ResolvedApp | null;
	expiresAt: number;
	epoch: string | null;
	/** When apps/api produced the value; bounds how long a stale copy may be served. */
	cachedAt: number;
}

interface ResolutionEpoch {
	// null is a confirmed missing marker. undefined cannot authorize cache use.
	epoch: string | null | undefined;
	expiresAt: number;
	refreshAt: number;
	/** The read in flight, so a request without a confirmed epoch can wait for it. */
	pending?: Promise<void>;
}

const APP_RESOLUTION_TTL_MS = 60_000;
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
/**
 * Start a background refresh only after the request that found the stale
 * snapshot has passed its pre-tool checks. Started at once, the refresh's
 * `apps.getBySlugWithTools` (1.5–2.8 s of CPU on a cold apps/api isolate) ran
 * beside that request's external-agent session check on the same isolate, and
 * the check overran its 3 s budget (18 Dec 2026). The delay plus
 * {@link APP_RESOLUTION_REFRESH_TIMEOUT_MS} stays under
 * {@link APP_RESOLUTION_WEDGE_EVICT_MS}.
 */
const APP_RESOLUTION_REFRESH_DELAY_MS = 4_000;
const APP_RESOLUTION_NEGATIVE_TTL_MS = 5_000;
const APP_RESOLUTION_WRITE_RETRY_DELAY_MS = 1_000;
const MAX_APP_RESOLUTION_CACHE_ENTRIES = 500;
const appResolutionCache = new Map<string, CachedResolvedApp>();
const appResolutionInFlight = new Map<string, Promise<ResolvedApp | null>>();
const resolutionEpochs = new Map<string, ResolutionEpoch>();

// Once the isolate has checked the epoch, it can reuse an R2 snapshot
// across colos without hydrating hundreds of tool schemas from apps/api.
// Negative results stay local so a new app isn't hidden across all colos.
const APP_RESOLUTION_R2_HARD_TTL_MS = 600_000;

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

function appResolutionR2Key(cacheKey: string): string {
	// Keys are short and already opaque (`mcp-subdomain:<slug>` /
	// `custom:<domain>`); encode so a domain cannot escape the prefix.
	// Older gateways expect a full app and tool list at v1 custom keys.
	const version = cacheKey.startsWith("custom:") ? "v2" : "v1";
	return `app-resolution/${version}/${encodeURIComponent(cacheKey)}`;
}

function appResolutionEpochR2Key(cacheKey: string): string {
	return `app-resolution-epoch/v1/${encodeURIComponent(cacheKey)}`;
}

async function readEpochMarker(
	object: R2ObjectBody | null,
): Promise<string | null> {
	if (!object) return null;
	const metadataEpoch = object.customMetadata?.epoch;
	if (metadataEpoch) {
		void object.body.cancel().catch(() => {});
		return metadataEpoch;
	}
	const value = (await object.json()) as { epoch?: unknown };
	if (typeof value?.epoch !== "string")
		throw new Error("Invalid app resolution epoch");
	return value.epoch;
}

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
		const object = await bucket.get(appResolutionEpochR2Key(cacheKey));
		r2HeadersMs = Date.now() - startedAt;
		const epoch = await readEpochMarker(object);
		// Update only this read's entry. A purge or replacement detaches it,
		// so a late R2 response cannot republish an obsolete epoch.
		entry.epoch = epoch;
		entry.expiresAt = startedAt + APP_RESOLUTION_EPOCH_TTL_MS;
		if (slow || Math.random() < 0.1) {
			log.info("App resolution epoch read completed", {
				event: "cache_read.completed",
				step: "app_resolution_epoch_read",
				durationMs: Date.now() - startedAt,
				r2HeadersMs,
				outcome: "ok",
				reason: slow ? "slow" : undefined,
			});
		}
	} catch (error) {
		entry.refreshAt = 0;
		log.warn("App resolution epoch read failed", {
			event: "resolution.epoch_read_failed",
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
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
		await Promise.all(
			keys.map((key) =>
				env.AGGREGATE_CACHE!.put(
					appResolutionEpochR2Key(key),
					JSON.stringify({ epoch }),
					{
						customMetadata: { epoch },
					},
				),
			),
		);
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
		await env.AGGREGATE_CACHE.delete(keys.map(appResolutionR2Key));
		r2Deleted = keys.length;
	}
	return { localEntries, r2Deleted };
}

async function readAppResolutionR2(
	env: CloudflareEnv,
	cacheKey: string,
	epoch: string | null,
	options?: { allowExpired?: boolean },
): Promise<{ value: ResolvedApp; stale: boolean; cachedAt: number } | null> {
	try {
		if (!("AGGREGATE_CACHE" in env) || !env.AGGREGATE_CACHE) return null;
		const bucket = env.AGGREGATE_CACHE;
		// Budgeted (get + body read together): an unbudgeted R2 hang here wedges
		// the shared in-flight resolver below into a silent hang. On the budget
		// tripping the helper emits the
		// structured diagnosis line and this read fails open to the live resolve.
		const wrapped = await withStepBudget(
			"app_resolution_l2_read",
			CACHE_TIER_BUDGET_MS,
			(async () => {
				const obj = await bucket.get(appResolutionR2Key(cacheKey));
				if (!obj) return null;
				return (await obj.json()) as {
					cachedAt?: number;
					app?: ResolvedApp;
					epoch?: string | null;
				};
			})(),
			cacheKey,
		);
		if (!wrapped) return null;
		const value = wrapped?.app;
		if (!value?.app) return null;
		if ((wrapped.epoch ?? null) !== epoch) return null;
		const cachedAt =
			typeof wrapped.cachedAt === "number" ? wrapped.cachedAt : 0;
		const age = Date.now() - cachedAt;
		if (age >= APP_RESOLUTION_R2_HARD_TTL_MS && !options?.allowExpired) {
			return null;
		}
		return { value, stale: age >= APP_RESOLUTION_TTL_MS, cachedAt };
	} catch (error) {
		// A budget trip already emitted its structured diagnosis line.
		if (!(error instanceof StepBudgetExceededError)) {
			log.warn("App resolution cache read failed", {
				event: "resolution.cache_read_failed",
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			});
		}
		return null;
	}
}

async function writeAppResolutionR2(
	env: CloudflareEnv,
	cacheKey: string,
	value: ResolvedApp,
	epoch: string | null,
	cachedAt: number,
	ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
	const bucket = env.AGGREGATE_CACHE;
	if (!bucket) return;
	const startedAt = Date.now();
	let payloadBytes: number | undefined;
	let attempt = 1;
	try {
		const key = appResolutionR2Key(cacheKey);
		const appJson = JSON.stringify(value);
		const contentHash = await sha256Hex(appJson);
		const epochMetadata = epoch ?? "";
		await runCacheWrite(
			"app_resolution_l2_write",
			async () => {
				const existing = await bucket.head(key);
				const metadata = existing?.customMetadata;
				const storedAt = Number(metadata?.cachedAt);
				// Renew unchanged snapshots after a successful refresh halfway to
				// expiry, even if only warm isolates have been serving the app.
				if (
					metadata?.epoch === epochMetadata &&
					(storedAt > cachedAt ||
						(metadata.contentHash === contentHash &&
							cachedAt - storedAt < APP_RESOLUTION_R2_HARD_TTL_MS / 2))
				)
					return;

				// Check the marker after reading the ETag so an older refresh cannot
				// replace a snapshot already published under a newer epoch.
				const epochIsCurrent = async () =>
					(await readEpochMarker(
						await bucket.get(appResolutionEpochR2Key(cacheKey)),
					)) === epoch;
				if (!(await epochIsCurrent())) return;

				const body = `{"cachedAt":${cachedAt},"app":${appJson},"epoch":${JSON.stringify(epoch)}}`;
				payloadBytes = new TextEncoder().encode(body).byteLength;
				const options: R2PutOptions = {
					onlyIf: existing
						? { etagMatches: existing.etag }
						: new Headers({ "If-None-Match": "*" }),
					httpMetadata: { contentType: "application/json" },
					customMetadata: {
						epoch: epochMetadata,
						contentHash,
						cachedAt: String(cachedAt),
					},
				};

				for (;;) {
					try {
						// A lost precondition returns null; the other writer won.
						await bucket.put(key, body, options);
						return;
					} catch (error) {
						if (mcpErrorCode(error) !== "10058") throw error;
						if (attempt === 1) {
							await new Promise<void>((resolve) =>
								setTimeout(resolve, APP_RESOLUTION_WRITE_RETRY_DELAY_MS),
							);
						}
						// R2 can throttle concurrent PUTs before checking the
						// precondition. Recheck the same version before retrying.
						if (
							(await bucket.head(key))?.etag !== existing?.etag ||
							!(await epochIsCurrent())
						)
							return;
						if (attempt === 2) throw error;
						attempt++;
					}
				}
			},
			{ ctx, resource: cacheKey },
		);
	} catch (error) {
		const errorCode = mcpErrorCode(error);
		log.warn("App resolution cache write failed", {
			event: "resolution.cache_write_failed",
			outcome: "unavailable",
			...mcpFailureClass(error),
			...(errorCode && { errorCode }),
			...(payloadBytes !== undefined && { payloadBytes }),
			attempt,
			durationMs: Date.now() - startedAt,
			error: contentFreeMcpException(error),
		});
	}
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

export function resolveAppBySlug(
	slug: string,
	env: CloudflareEnv,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<ResolvedApp | null> {
	return resolveAppFromHostname({ type: "subdomain", appSlug: slug }, env, ctx);
}

/**
 * The app this isolate last resolved for a host, without any I/O. It may be
 * past its TTL or epoch, so use it only to attribute an edge denial, never to
 * serve a request.
 */
export function peekResolvedAppForAttribution(
	hostnameInfo: HostnameInfo,
): ResolvedApp | null {
	if (hostnameInfo.type === "base_domain") return null;
	return (
		appResolutionCache.get(resolutionCacheKey(hostnameInfo))?.value ?? null
	);
}

function resolutionCacheKey(hostnameInfo: HostnameInfo): string {
	return hostnameInfo.type === "subdomain"
		? `mcp-subdomain:${hostnameInfo.appSlug ?? "unknown"}`
		: `custom:${hostnameInfo.customDomain ?? "unknown"}`;
}

export async function resolveAppFromHostname(
	hostnameInfo: HostnameInfo,
	env: CloudflareEnv,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<ResolvedApp | null> {
	if (hostnameInfo.type === "base_domain") {
		return null;
	}

	const snapshot = await resolveHostnameSnapshot(hostnameInfo, env, ctx);
	if (hostnameInfo.type !== "custom" || !snapshot) return snapshot;

	// Cache the domain binding under its own epoch. Every hostname for the app
	// uses the slug snapshot for the full app and tool list.
	const resolved = await resolveAppBySlug(snapshot.app.slug, env, ctx);
	if (!resolved) return snapshot;
	if (resolved.app.id !== snapshot.app.id) return null;
	return resolved.app.domain === null
		? { ...resolved, app: { ...resolved.app, domain: snapshot.app.domain } }
		: resolved;
}

async function resolveHostnameSnapshot(
	hostnameInfo: HostnameInfo,
	env: CloudflareEnv,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<ResolvedApp | null> {
	const cacheKey = resolutionCacheKey(hostnameInfo);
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

	// Bounded retry lives inside the resolver so it is shared by the single
	// in-flight promise — one retry budget serves all concurrent callers of this
	// cacheKey (retrying at the call site would fan out a thundering herd onto a
	// warming apps/api). A final failure still throws → nothing is cached.
	// A thunk, not an eagerly-started promise. `withUpstreamRetry` is async, so
	// calling it fires the request immediately — which would hit apps/api on every
	// resolve and make the L2 read pointless.
	const runLive = (retry?: { timeoutMs: number; maxAttempts: number }) => {
		const client = getApiClient({
			serviceFetch: env.API_SERVICE,
			headers: { "X-Tedix-Tedi-Scopes": "apps:read" },
		});
		return withUpstreamRetry(
			async () => {
				if (hostnameInfo.type === "subdomain" && hostnameInfo.appSlug) {
					const result = await client.apps.getBySlugWithTools({
						slug: hostnameInfo.appSlug,
					});
					if (!result.app) return null;
					const metadata = result.app.metadata as AppMetadata | null;
					return {
						tools: result.tools ?? [],
						app: {
							id: result.app.id,
							name: result.app.name,
							slug: result.app.slug,
							domain: result.app.primaryDomain,
							organizationId: result.app.organizationId,
							description: result.app.description,
							logoUrl: result.app.logoUrl,
							customMcpDomain: result.app.customMcpDomain,
							openaiChallengeToken: result.app.openaiChallengeToken,
							openaiAppId: result.app.openaiAppId,
							appStoreStatus: result.app.appStoreStatus,
							visibility: result.app.visibility,
							discoveryStatus: result.app.discoveryStatus,
							metadata,
						},
						metadata: metadata ?? null,
						catalogMcp: result.catalogMcp ?? null,
						catalogResources: result.catalogResources ?? [],
						catalogResourceTemplates: result.catalogResourceTemplates ?? [],
						catalogPrompts: result.catalogPrompts ?? [],
					};
				}
				if (hostnameInfo.type === "custom" && hostnameInfo.customDomain) {
					const domainResult = await client.apps.getByDomain({
						domain: hostnameInfo.customDomain,
					});
					if (!domainResult.app) return null;

					return {
						app: domainResult.app,
						metadata: null,
						tools: [],
					};
				}
				return null;
			},
			{ operation: "resolve_app", resource: cacheKey, ...retry },
		);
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
	// checks are done; see APP_RESOLUTION_REFRESH_DELAY_MS.
	const refreshInBackground = () => {
		if (!ctx || appResolutionInFlight.has(refreshKey)) return;
		const refresh = new Promise((resolve) =>
			setTimeout(resolve, APP_RESOLUTION_REFRESH_DELAY_MS),
		)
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
					log.warn("App resolution refresh failed", {
						event: "resolution.refresh_failed",
						outcome: "unavailable",
						error: contentFreeMcpException(error),
					});
					return null;
				},
			);
		trackInFlightLoad(appResolutionInFlight, refreshKey, refresh, {
			step: "app_resolution_refresh",
			wedgeEvictMs: APP_RESOLUTION_WEDGE_EVICT_MS,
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

// =============================================================================
// CORS CONFIGURATION
// =============================================================================

export function getCorsOrigins(env: CloudflareEnv): string[] {
	const origins: string[] = [];

	const envUrls = [env.MCP_URL, env.MCP_UI_URL, env.API_URL].filter(Boolean);

	for (const urlStr of envUrls) {
		if (!urlStr) continue;
		try {
			const url = new URL(urlStr);
			origins.push(url.origin);

			const hostParts = url.hostname.split(".");
			if (hostParts.length > 2) {
				const rootDomain = hostParts.slice(-2).join(".");
				origins.push(`${url.protocol}//${rootDomain}`);
			}
		} catch {
			// Invalid URL, skip
		}
	}

	return [...new Set(origins)];
}

export function buildCorsOrigins(
	env: CloudflareEnv,
	appMetadata?: AppMetadata | null,
): string[] {
	const envOrigins = getCorsOrigins(env);
	const appOrigins = appMetadata?.mcpConfig?.corsOrigins ?? [];
	return [...new Set([...envOrigins, ...appOrigins])];
}
