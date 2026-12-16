import {
	buildMcpAggregateCacheDataPoint,
	type McpAggregateCacheDataPointEvent,
} from "@tedix/api-contract/schemas/mcp-analytics";
import { createTelemetryWriter } from "@tedix/worker-kit/telemetry";
import type {
	AggregateAppEntry,
	AggregatedMcpSurface,
} from "./aggregate-types";
import { internalToolCache } from "./aggregate-internal-tools";
import { writeAggregateActivationEpoch } from "./aggregate-activation-epoch";
import {
	createAggregateCacheKeyHash,
	hashAggregateCacheKey,
} from "./lib/cache-key-hash";
import { compressCacheJsonStream } from "./lib/cache-compression";
import {
	runCacheWrite,
	StepBudgetExceededError,
	withCacheReadBudget,
} from "./lib/step-budget";
import { contentFreeMcpException, createMcpLogger } from "./log";
const log = createMcpLogger("mcp.router");

export type AggregateSurfaceCacheEntry = {
	result: AggregatedMcpSurface;
	expiresAt: number;
	/**
	 * Past `expiresAt` and before this, the isolate serves the entry while one
	 * background load refreshes it. Bounded by the snapshot's age, as L2 is.
	 */
	servableUntil: number;
	/** Content hash of the serialized snapshot this object was built from. */
	generation?: string;
};
// Counts retained tool rows on every mutation so the budget check stays O(1);
// summing the map per release multiplied the eviction cost by every entry.
class RetainedRowsSurfaceCache extends Map<string, AggregateSurfaceCacheEntry> {
	retainedRows = 0;
	override set(key: string, entry: AggregateSurfaceCacheEntry): this {
		this.retainedRows -= this.get(key)?.result.tools.length ?? 0;
		this.retainedRows += entry.result.tools.length;
		return super.set(key, entry);
	}
	override delete(key: string): boolean {
		this.retainedRows -= this.get(key)?.result.tools.length ?? 0;
		return super.delete(key);
	}
	override clear(): void {
		this.retainedRows = 0;
		super.clear();
	}
}
export const aggregateSurfaceCache = new RetainedRowsSurfaceCache();
export const aggregateSurfaceInFlight = new Map<
	string,
	Promise<AggregatedMcpSurface>
>();
// Surfaces retain complete parsed schemas. Bound isolate retention under
// arbitrary namespace subsets and activation epochs; L2/R2 remain available.
// Entry counts do not bound heap: ten retained organization graphs measured
// 80-84 MB (about 5 KB per tool row with schemas) and left a 128 MB isolate no
// room for the request that followed (`exceededMemory`, 6-7 Nov 2026). Rows
// are the proxy a test can count; the budget keeps retained graphs near 30 MB
// and releases the least recently used graph first.
export const MAX_AGGREGATE_SURFACE_RETAINED_ROWS = 6_000;
export const AGGREGATE_SURFACE_CACHE_TTL_MS = 120_000;

/** Release entries past their stale ceiling, including keys never read again. */
export function pruneAggregateSurfaceCache(now = Date.now()): void {
	for (const [key, entry] of aggregateSurfaceCache) {
		if (Math.max(entry.expiresAt, entry.servableUntil) <= now)
			aggregateSurfaceCache.delete(key);
	}
}

/**
 * Retain a surface in L1. Nested graphs under a cached root are not retained:
 * the root already holds their tools. Transient index builders also release
 * nested graphs, so visiting organizations cannot retain the whole selection.
 * `cachedAt` is when the snapshot was built; an expired entry stays servable
 * until the L2 hard TTL from then, so no copy is served older than L2 allows.
 */
export function rememberAggregateSurface(
	cacheKey: string,
	result: AggregatedMcpSurface,
	retain: boolean,
	generation?: string,
	cachedAt?: number,
) {
	if (!retain) return;
	pruneAggregateSurfaceCache();
	// Delete first so a rewritten key lands in the newest (most recently used)
	// position.
	aggregateSurfaceCache.delete(cacheKey);
	const expiresAt = Date.now() + AGGREGATE_SURFACE_CACHE_TTL_MS;
	aggregateSurfaceCache.set(cacheKey, {
		result,
		expiresAt,
		servableUntil:
			cachedAt === undefined ? expiresAt : cachedAt + AGGREGATE_L2_HARD_TTL_MS,
		...(generation ? { generation } : {}),
	});
	// Newest last: release least recently used graphs until the row budget
	// holds. The entry just written always stays, however large.
	for (const key of aggregateSurfaceCache.keys()) {
		if (
			key === cacheKey ||
			aggregateSurfaceRetainedRows() <= MAX_AGGREGATE_SURFACE_RETAINED_ROWS
		)
			break;
		aggregateSurfaceCache.delete(key);
	}
}

/** Tool rows held by every retained surface in this isolate. */
export function aggregateSurfaceRetainedRows(): number {
	return aggregateSurfaceCache.retainedRows;
}

/** Shard-backed requests fetch individual definitions and need no full schema graphs. */
export function releaseAggregateSchemaCaches(): void {
	aggregateSurfaceCache.clear();
	internalToolCache.clear();
}

/** Mark an L1 entry as recently used so the row budget releases others first. */
export function touchAggregateSurface(cacheKey: string): void {
	const entry = aggregateSurfaceCache.get(cacheKey);
	if (!entry) return;
	aggregateSurfaceCache.delete(cacheKey);
	aggregateSurfaceCache.set(cacheKey, entry);
}

/**
 * One aggregate snapshot, shared by the L2 and R2 writes.
 *
 * Root surfaces serialize to ~25 MB. Holding that text, its encoded bytes and
 * a gzip input copy beside the graph being served crossed the 128 MB isolate
 * limit during stale revalidations (tedix-unified `exceededMemory`, 12 Dec
 * 2026). The text is never built: `generation` hashes the JSON piece by piece
 * and `body` streams the same JSON again for each write. `generation` equals
 * `hashAggregateCacheKey(JSON.stringify(surface))`, so a reader can recognize
 * a snapshot it already holds in memory without parsing it again.
 */
export type SerializedAggregateSnapshot = {
	/** A new UTF-8 stream of the snapshot JSON on every call. */
	body: () => ReadableStream<Uint8Array>;
	/** JSON length in UTF-16 code units. */
	length: number;
	generation: string;
	cachedAt: number;
};

/** The pieces of `JSON.stringify(surface)`, one array element at a time. */
function* aggregateSnapshotPieces(
	surface: AggregatedMcpSurface,
): Generator<string> {
	let separator = "{";
	for (const [key, value] of Object.entries(surface)) {
		if (Array.isArray(value)) {
			yield `${separator}${JSON.stringify(key)}:[`;
			for (let index = 0; index < value.length; index++) {
				yield (index ? "," : "") + (JSON.stringify(value[index]) ?? "null");
			}
			yield "]";
		} else {
			const text = JSON.stringify(value);
			if (text === undefined) continue;
			yield `${separator}${JSON.stringify(key)}:${text}`;
		}
		separator = ",";
	}
	yield separator === "{" ? "{}" : "}";
}

const SNAPSHOT_STREAM_CHUNK_CHARS = 64 * 1024;

export function aggregateSnapshotStream(
	surface: AggregatedMcpSurface,
): ReadableStream<Uint8Array> {
	const pieces = aggregateSnapshotPieces(surface);
	const encoder = new TextEncoder();
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			let text = "";
			while (text.length < SNAPSHOT_STREAM_CHUNK_CHARS) {
				const next = pieces.next();
				if (next.done) {
					if (text) controller.enqueue(encoder.encode(text));
					controller.close();
					return;
				}
				text += next.value;
			}
			controller.enqueue(encoder.encode(text));
		},
		cancel() {
			pieces.return(undefined);
		},
	});
}

export function serializeAggregateSnapshot(
	result: AggregatedMcpSurface,
	cachedAt = Date.now(),
): SerializedAggregateSnapshot {
	const hash = createAggregateCacheKeyHash();
	let length = 0;
	for (const piece of aggregateSnapshotPieces(result)) {
		hash.update(piece);
		length += piece.length;
	}
	return {
		body: () => aggregateSnapshotStream(result),
		length,
		generation: hash.digest(),
		cachedAt,
	};
}

// Bump when aggregation changes the meaning or shape of a serialized surface.
// D1 tool-contract changes are fenced separately by the activation epoch.
const AGGREGATE_SNAPSHOT_FORMAT = "aggregate-surface-v5";

export function aggregateSurfaceCacheKey(
	entries: AggregateAppEntry[],
	formatFingerprint = AGGREGATE_SNAPSHOT_FORMAT,
	activationEpoch = "initial",
	visited?: ReadonlySet<string>,
): string {
	return JSON.stringify({
		formatFingerprint,
		activationEpoch,
		...(visited?.size ? { visited: [...visited].sort() } : {}),
		entries: entries.map((entry) => ({
			slug: entry.slug,
			...(entry.projection ? { projection: entry.projection } : {}),
			...(entry.tenantMount ? { tenantMount: true } : {}),
			// An id-linked entry resolves by id under its host's ownership rule, so
			// it must never share a snapshot with a slug-keyed entry of that name.
			appId: entry.appId ?? null,
			hostOrganizationId: entry.hostOrganizationId ?? null,
			organizationId: entry.organizationId ?? null,
			prefix: entry.prefix ?? null,
			organizationMount: entry.organizationMount ?? false,
			connectionLabel: entry.connectionLabel ?? null,
			inheritedRoutingLabel: entry.inheritedRoutingLabel ?? null,
			tenantMcpBinding: entry.tenantMcpBinding ?? null,
			connectionProviderId: entry.connectionProviderId ?? null,
			connectionInstanceId: entry.connectionInstanceId ?? null,
			inheritedAccountDefault: entry.inheritedAccountDefault ?? false,
			connectionScope: entry.connectionScope ?? null,
			connectionScopes: entry.connectionScopes ?? null,
			endpointPrefixes: entry.endpointPrefixes ?? null,
			toolIds: entry.toolIds ?? null,
			readOnly: entry.readOnly ?? null,
			forwardedQueryParams: entry.forwardedQueryParams ?? null,
		})),
	});
}

// ── Durable L2 aggregate-surface cache (Workers Cache API) + stale-while-revalidate ──
// L1 (aggregateSurfaceCache) is in-memory per-isolate and lost on recycle; L2
// (`caches.default`) is a per-colo durable blob that survives isolate recycle —
// a cold isolate reads the precomputed surface instead of re-running the ~4-7s
// live D1/service-binding fan-out (Cloudflare's "cold isolate reads an artifact"
// pattern; no new binding, no edge D1 write).
//
// Stale-while-revalidate: an L2 entry is kept for AGGREGATE_L2_HARD_TTL but is
// treated as fresh only within the soft 120s window. Between soft and hard the
// stale surface is served immediately (no 4-7s block) while one background
// rebuild refreshes L1+L2 via ctx.waitUntil. This removes the cold-rebuild
// latency cliff for every request after the first populate. Worst-case staleness
// is bounded by the hard TTL; format, activation and aggregate config changes
// bust the key. Fully fail-safe: any Cache API error or
// background-rebuild failure falls through to (or leaves intact) a live rebuild.
const AGGREGATE_L2_HARD_TTL_MS = 600_000; // serve-stale ceiling (10 min)
const AGGREGATE_L2_HARD_TTL_SECONDS = AGGREGATE_L2_HARD_TTL_MS / 1000;
// Keys with a background revalidation running in this isolate (at most one).
export const aggregateRevalidateInFlight = new Set<string>();
type AggregateL2Read = {
	surface: AggregatedMcpSurface;
	stale: boolean;
	generation?: string;
	/** When the snapshot was built. */
	cachedAt: number;
	/** True when the in-memory `reuse` object was returned without parsing. */
	reused: boolean;
};
type AggregateTierReadOptions = {
	allowExpired?: boolean;
	/**
	 * The isolate's last copy for this key, possibly expired. A tier holding the
	 * same generation returns this object and never reads its body: parsing a
	 * root snapshot allocates ~25 MB of text plus its object graph, and a new
	 * object also discards every revision-owned catalog projection.
	 */
	reuse?: AggregateSurfaceCacheEntry;
	promoteToL2?: boolean;
	ctx?: Pick<ExecutionContext, "waitUntil">;
};
const AGGREGATE_CACHED_AT_HEADER = "X-Tedix-Aggregate-Cached-At";
const AGGREGATE_GENERATION_HEADER = "X-Tedix-Aggregate-Generation";

function aggregateL2Request(cacheKey: string): Request {
	return aggregateL2RequestFromHash(hashAggregateCacheKey(cacheKey));
}

function aggregateL2RequestFromHash(cacheKeyHash: string): Request {
	return new Request(
		`https://aggregate-cache.mcp.tedix.internal/v1/${cacheKeyHash}`,
	);
}

// Releasing an unread body is best effort and never awaited: cancelling one
// branch of a teed stream settles only once every branch is cancelled.
function cancelSnapshotBody(cancel: () => unknown): void {
	void Promise.resolve()
		.then(cancel)
		.catch(() => {});
}

type SnapshotBodySource = {
	cachedAt: string | null | undefined;
	generation: string | null | undefined;
	json: () => Promise<unknown>;
	cancel: () => unknown;
};

type SnapshotBodyRead = {
	surface: AggregatedMcpSurface | undefined;
	cachedAt: number;
	generation?: string;
	reused: boolean;
};

/**
 * Decode one tier's snapshot. Current snapshots carry their age and generation
 * as metadata, so a reader can decide to skip the body before reading it.
 */
async function readSnapshotBody(
	source: SnapshotBodySource,
	reuse: AggregateSurfaceCacheEntry | undefined,
	isAbandoned: () => boolean,
	release?: () => void,
): Promise<SnapshotBodyRead | null> {
	if (isAbandoned()) {
		cancelSnapshotBody(source.cancel);
		return null;
	}
	const cachedAt = Number(source.cachedAt);
	if (source.generation && Number.isFinite(cachedAt)) {
		if (reuse?.generation === source.generation) {
			cancelSnapshotBody(source.cancel);
			return {
				surface: reuse.result,
				cachedAt,
				generation: source.generation,
				reused: true,
			};
		}
		// The isolate's expired copy is being replaced; let it go before the
		// replacement is parsed instead of holding both graphs.
		release?.();
		return {
			surface: (await source.json()) as AggregatedMcpSurface,
			cachedAt,
			generation: source.generation,
			reused: false,
		};
	}
	cancelSnapshotBody(source.cancel);
	return null;
}

/** Drop an expired L1 entry unless a newer one already replaced it. */
function releaseReusedSurface(
	cacheKey: string,
	reuse: AggregateSurfaceCacheEntry | undefined,
): (() => void) | undefined {
	if (!reuse) return undefined;
	return () => {
		if (aggregateSurfaceCache.get(cacheKey) === reuse)
			aggregateSurfaceCache.delete(cacheKey);
	};
}

function toTierRead(
	read: SnapshotBodyRead | null,
	hardTtlMs: number,
	allowExpired = false,
): AggregateL2Read | null {
	const surface = read?.surface;
	// Never serve a degraded/foreign snapshot — degraded surfaces are not
	// written, but guard defensively against an older/foreign entry.
	if (!read || !surface || surface.degraded) return null;
	const age = Date.now() - read.cachedAt;
	if (age >= hardTtlMs && !allowExpired) return null; // too stale → rebuild
	return {
		surface,
		stale: age >= AGGREGATE_SURFACE_CACHE_TTL_MS,
		cachedAt: read.cachedAt,
		...(read.generation ? { generation: read.generation } : {}),
		reused: read.reused,
	};
}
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
export async function readAggregateL2(
	cacheKey: string,
	options: AggregateTierReadOptions = {},
): Promise<AggregateL2Read | null> {
	// A budget trip stops waiting but cannot cancel the read. Without this flag
	// the abandoned read went on to parse the snapshot while the caller built a
	// second copy on the next tier.
	let abandoned = false;
	let phase: "match" | "body" | undefined;
	let snapshotBytes: number | undefined;
	try {
		if (typeof caches === "undefined" || !caches.default) return null;
		// Budgeted (match + body read together): an unbudgeted Cache API hang here
		// sits at the top of the shared aggregate load — the silent-hang class in
		// `docs/engineering/mcp/runtime.md`. A trip emits the
		// diagnosis line and fails open to the next tier.
		const read = await withCacheReadBudget(
			"aggregate_l2_read",
			async () => {
				phase = "match";
				const hit = await caches.default.match(aggregateL2Request(cacheKey));
				if (!hit) return null;
				return readSnapshotBody(
					{
						cachedAt: hit.headers.get(AGGREGATE_CACHED_AT_HEADER),
						generation: hit.headers.get(AGGREGATE_GENERATION_HEADER),
						json: () => {
							phase = "body";
							const length = hit.headers.get("Content-Length");
							if (length && /^\d+$/.test(length))
								snapshotBytes = Number(length);
							return hit.json();
						},
						cancel: () => hit.body?.cancel(),
					},
					options.reuse,
					() => abandoned,
					releaseReusedSurface(cacheKey, options.reuse),
				);
			},
			cacheKey,
			undefined,
			options.ctx,
		).catch((error: unknown) => {
			abandoned = true;
			throw error;
		});
		return toTierRead(read, AGGREGATE_L2_HARD_TTL_MS);
	} catch (error) {
		if (error instanceof StepBudgetExceededError) {
			// A lane skip never starts a Cache API operation.
			if (phase)
				log.warn("Aggregate Cache API read timed out", {
					event: "aggregate.l2_read_timeout",
					step: "l2",
					reason: phase,
					payloadBytes: snapshotBytes,
					outcome: "unavailable",
				});
		} else {
			log.warn("Aggregate cache read failed", {
				event: "aggregate.cache_read_failed",
				step: "l2",
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			});
		}
		return null;
	}
}
export async function writeAggregateL2(
	cacheKey: string,
	snapshot: Pick<SerializedAggregateSnapshot, "generation" | "cachedAt"> & {
		/** A ready stream may be a teed branch, which buffers until read. */
		body: ReadableStream<Uint8Array> | SerializedAggregateSnapshot["body"];
	},
	ctx?: object,
): Promise<void> {
	try {
		if (typeof caches === "undefined" || !caches.default) return;
		await runCacheWrite(
			"aggregate_l2_write",
			() =>
				caches.default.put(
					aggregateL2Request(cacheKey),
					new Response(
						typeof snapshot.body === "function"
							? snapshot.body()
							: snapshot.body,
						{
							headers: {
								"Content-Type": "application/json",
								"Cache-Control": `max-age=${AGGREGATE_L2_HARD_TTL_SECONDS}`,
								[AGGREGATE_CACHED_AT_HEADER]: String(snapshot.cachedAt),
								[AGGREGATE_GENERATION_HEADER]: snapshot.generation,
							},
						},
					),
				),
			{
				ctx,
				resource: cacheKey,
				immediate: typeof snapshot.body !== "function",
			},
		);
	} catch (error) {
		log.warn("Aggregate cache write failed", {
			event: "aggregate.cache_write_failed",
			step: "l2",
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
	}
}

// A stale snapshot used to be rebuilt by every isolate whose 120s L1 entry
// expired, because each one found its own last write stale. Each rebuild holds
// a second root surface plus its serialized text next to the copy the isolate
// is serving, which is how connect isolates crossed 128 MB. A short colo-local
// lease lets one isolate rebuild a key while the others keep serving the stale
// snapshot, which stays bounded by the hard TTL. Any lease failure fails open
// to the previous behavior (rebuild).
const AGGREGATE_REVALIDATION_LEASE_SECONDS = 60;

function aggregateRevalidationLeaseRequest(cacheKey: string): Request {
	return new Request(
		`https://aggregate-cache.mcp.tedix.internal/v1/revalidation-lease/${hashAggregateCacheKey(cacheKey)}`,
	);
}

export async function claimAggregateRevalidationLease(
	cacheKey: string,
): Promise<boolean> {
	try {
		if (typeof caches === "undefined" || !caches.default) return true;
		const request = aggregateRevalidationLeaseRequest(cacheKey);
		return await withCacheReadBudget(
			"aggregate_revalidation_lease",
			async () => {
				const held = await caches.default.match(request);
				if (held) {
					cancelSnapshotBody(() => held.body?.cancel());
					return false;
				}
				await caches.default.put(
					request,
					new Response("1", {
						headers: {
							"Cache-Control": `max-age=${AGGREGATE_REVALIDATION_LEASE_SECONDS}`,
						},
					}),
				);
				return true;
			},
			cacheKey,
		);
	} catch {
		return true;
	}
}

// ── L3: durable global aggregate cache (R2 bucket AGGREGATE_CACHE) ──
// L2 (`caches.default`) is per-colo and capped at 10 min; a cold isolate in a
// brand-new colo, or after the L2 hard TTL under sparse traffic, still pays the
// ~6.4s live fan-out (confirmed via the `aggregate_cache`/cold_rebuild ae
// metric). R2 is account-global and durable, so it serves the precomputed
// surface to the first cold isolate in any colo — Cloudflare's spec.json-in-R2
// pattern. SWR semantics like L2 but a longer 1h hard TTL (R2 is durable).
// Fully fail-safe: any R2 error falls through to the next tier / live rebuild.
const AGGREGATE_R2_HARD_TTL_MS = 3_600_000; // serve-stale ceiling (1 hour)
/** Skip re-uploading an unchanged R2 snapshot written within this window. */
export const AGGREGATE_R2_REFRESH_MS = 600_000;
function aggregateR2Key(cacheKey: string): string {
	return `aggregate-surface/v1/${hashAggregateCacheKey(cacheKey)}`;
}
export async function readAggregateR2(
	env: CloudflareEnv,
	cacheKey: string,
	options: AggregateTierReadOptions = {},
): Promise<AggregateL2Read | null> {
	let abandoned = false;
	let promotionBody: ReadableStream<Uint8Array> | undefined;
	try {
		const promoteToL2 =
			options.promoteToL2 &&
			typeof caches !== "undefined" &&
			Boolean(caches.default);
		if (!("AGGREGATE_CACHE" in env) || !env.AGGREGATE_CACHE) return null;
		const bucket = env.AGGREGATE_CACHE;
		// Budgeted (get + body read together): this read also backs the
		// join-deadline and degraded-rebuild stale fallbacks, where an unbudgeted
		// R2 hang turned "serve stale instead of waiting" into a silent hang.
		const read = await withCacheReadBudget(
			"aggregate_r2_read",
			async () => {
				const obj = await bucket.get(aggregateR2Key(cacheKey));
				if (!obj) return null;
				const isGzip =
					obj.customMetadata?.encoding === "gzip" ||
					obj.httpMetadata?.contentEncoding === "gzip";
				const canPromote =
					promoteToL2 &&
					obj.body &&
					obj.customMetadata?.generation &&
					Number.isFinite(Number(obj.customMetadata?.cachedAt));
				const decodedBody = () =>
					isGzip && obj.body
						? obj.body.pipeThrough(new DecompressionStream("gzip"))
						: obj.body;
				if (
					canPromote &&
					options.reuse?.generation === obj.customMetadata?.generation
				)
					promotionBody = decodedBody();
				return readSnapshotBody(
					{
						cachedAt: obj.customMetadata?.cachedAt,
						generation: obj.customMetadata?.generation,
						json: () => {
							if (!canPromote) {
								if (isGzip && obj.body) {
									return new Response(decodedBody()).json();
								}
								return obj.json();
							}
							const [parseBody, cacheBody] = decodedBody().tee();
							promotionBody = cacheBody;
							return new Response(parseBody).json();
						},
						cancel: () =>
							promotionBody && !abandoned ? undefined : obj.body?.cancel(),
					},
					options.reuse,
					() => abandoned,
					releaseReusedSurface(cacheKey, options.reuse),
				);
			},
			cacheKey,
			undefined,
			options.ctx,
		).catch((error: unknown) => {
			abandoned = true;
			throw error;
		});
		// allowExpired: stale-beats-degraded fallback — when a cold rebuild comes
		// back degraded (e.g. the API service binding is mid-deploy), an old full
		// surface is far better than a fresh 3-namespace toy surface.
		const result = toTierRead(
			read,
			AGGREGATE_R2_HARD_TTL_MS,
			options.allowExpired,
		);
		if (result && promoteToL2) {
			// Keep the original bytes: stringifying each parsed org graph again
			// overlaps another full snapshot with all the cold R2 reads.
			const write = writeAggregateL2(
				cacheKey,
				promotionBody && result.generation
					? {
							body: promotionBody,
							generation: result.generation,
							cachedAt: Date.now(),
						}
					: serializeAggregateSnapshot(result.surface),
				options.ctx,
			);
			options.ctx?.waitUntil(write);
		} else if (promotionBody) cancelSnapshotBody(() => promotionBody?.cancel());
		return result;
	} catch (error) {
		if (promotionBody) cancelSnapshotBody(() => promotionBody?.cancel());
		// A budget trip already emitted its structured diagnosis line.
		if (!(error instanceof StepBudgetExceededError)) {
			log.warn("Aggregate cache read failed", {
				event: "aggregate.cache_read_failed",
				step: "r2",
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			});
		}
		return null;
	}
}
export type AggregateR2WriteOptions = {
	/**
	 * Skip uploading when R2 already holds this exact generation written within
	 * {@link AGGREGATE_R2_REFRESH_MS}, or when the freshness check times out.
	 */
	skipIfFresh?: boolean;
	/** The request whose write lane runs the upload. */
	ctx?: object;
};
export async function writeAggregateR2(
	env: CloudflareEnv,
	cacheKey: string,
	snapshot: SerializedAggregateSnapshot,
	rootSlug: string | undefined,
	toolCount: number,
	options?: AggregateR2WriteOptions,
): Promise<void> {
	try {
		if (!("AGGREGATE_CACHE" in env) || !env.AGGREGATE_CACHE) return;
		const r2Key = aggregateR2Key(cacheKey);
		const bucket = env.AGGREGATE_CACHE;
		await runCacheWrite(
			"aggregate_r2_write",
			async () => {
				// The freshness probe shares the upload's slot. Starting it before
				// entering the lane competes with the uploads already in flight.
				if (options?.skipIfFresh && typeof bucket.head === "function") {
					const existing = await withCacheReadBudget(
						"aggregate_r2_head",
						() => bucket.head(r2Key),
						cacheKey,
						"warn",
					).catch((error: unknown) =>
						error instanceof StepBudgetExceededError ? undefined : null,
					);
					if (existing === undefined) return;
					const existingCachedAt = Number(existing?.customMetadata?.cachedAt);
					if (
						existing?.customMetadata?.generation === snapshot.generation &&
						Number.isFinite(existingCachedAt) &&
						Date.now() - existingCachedAt < AGGREGATE_R2_REFRESH_MS
					) {
						return;
					}
				}
				// Compress inside the lane so a queued write holds no gzip copy.
				const compressed = await compressCacheJsonStream(
					snapshot.body,
					snapshot.length,
				);
				return bucket.put(
					r2Key,
					compressed ?? (await new Response(snapshot.body()).text()),
					{
						httpMetadata: {
							contentType: "application/json",
							...(compressed ? { contentEncoding: "gzip" } : {}),
						},
						customMetadata: {
							cachedAt: String(snapshot.cachedAt),
							generation: snapshot.generation,
							...(compressed ? { encoding: "gzip" } : {}),
						},
					},
				);
			},
			{ ctx: options?.ctx, resource: cacheKey },
		);
	} catch (error) {
		log.warn("Aggregate cache write failed", {
			event: "aggregate.cache_write_failed",
			step: "r2",
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
		// Surface silent cache-write failures (e.g. the >1024-byte R2 key bug) as a
		// queryable metric — appSlug/appCount show which surface failed to cache.
		emitAggregateCacheMetric(env, {
			cacheEvent: "r2_write_failed",
			appSlug: rootSlug,
			toolCount,
		});
	}
}
/**
 * How long any caller will wait on an aggregate surface load before serving a
 * previously-cached (expired) snapshot instead.
 *
 * This does not make the rebuild faster — it stops the rebuild from being
 * something a request has to survive, because every caller joins the one
 * in-flight rebuild and a single cold key can otherwise stall every concurrent
 * request on the surface. The rebuild is never cancelled; it keeps running and
 * populates the caches for whoever comes next. See `docs/engineering/mcp/runtime.md`.
 */
/** Sentinel so a deadline win is distinguishable from a legitimate surface. */
const AGGREGATE_DEADLINE = Symbol("aggregate-join-deadline");

const AGGREGATE_JOIN_DEADLINE_MS = 8_000;

/**
 * Snapshot-backed roots try a fallback after {@link AGGREGATE_JOIN_DEADLINE_MS}.
 *
 * On deadline, fall back to the newest snapshot R2 has, however old. That is the
 * same "stale beats nothing" judgement the degraded-rebuild path below already
 * makes, applied to slowness instead of upstream failure. If R2 has nothing at
 * all — a genuinely first-ever build for this key — waiting is the only correct
 * option, because an empty surface would silently hide every tool.
 */
export async function joinAggregateLoad(
	load: Promise<AggregatedMcpSurface>,
	cacheKey: string,
	env: CloudflareEnv,
	rootSlug: string | undefined,
	kind: "cold" | "joined",
	deadlineMs: number = AGGREGATE_JOIN_DEADLINE_MS,
	cacheSnapshot = true,
	nested = false,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<AggregatedMcpSurface> {
	// Nested deadline fallbacks parsed 9–25 MB snapshots alongside the live build
	// in the same isolate. Let their budgeted load finish without a second graph.
	// Transient roots have no safe serialized fallback either.
	if (!cacheSnapshot || nested) return load;
	// The load owns its own lifecycle; a deadline here must never turn into an
	// unhandled rejection when we stop waiting on it.
	load.catch(() => {});

	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<typeof AGGREGATE_DEADLINE>((resolve) => {
		timer = setTimeout(() => resolve(AGGREGATE_DEADLINE), deadlineMs);
	});
	try {
		const winner = await Promise.race([load, deadline]);
		if (winner !== AGGREGATE_DEADLINE) return winner;
	} finally {
		if (timer) clearTimeout(timer);
	}

	const expired = await readAggregateR2(env, cacheKey, {
		allowExpired: true,
		ctx,
	});
	if (expired) {
		console.warn(
			JSON.stringify({
				_cm: "aggregate",
				event: "join_deadline_stale_fallback",
				kind,
				deadlineMs,
				staleToolCount: expired.surface.tools.length,
			}),
		);
		emitAggregateCacheMetric(env, {
			cacheEvent: "join_deadline_stale_fallback",
			appSlug: rootSlug,
			toolCount: expired.surface.tools.length,
		});
		return expired.surface;
	}

	// Nothing cached has ever existed for this key. Serving an empty surface here
	// would look like "all tools disappeared", which is worse than being slow.
	console.warn(
		JSON.stringify({
			_cm: "aggregate",
			event: "join_deadline_no_fallback",
			kind,
			deadlineMs,
		}),
	);
	return load;
}
/** Compact discovery shards (`aggregate-discovery-shards.ts`), fenced by epoch. */
export const DISCOVERY_SHARD_PREFIX = "aggregate-discovery/v1/";
/**
 * Each mount's last written shard, independent of the epoch. A purge keeps
 * these so Connect serves the previous index while new shards rebuild.
 */
export const DISCOVERY_SHARD_LAST_PREFIX = "aggregate-discovery-last/v1/";

export async function purgeAggregateSurfaceCaches(env: CloudflareEnv) {
	let deleted = 0;
	let l2Deleted = 0;
	const activationEpoch = crypto.randomUUID();
	await writeAggregateActivationEpoch(env, activationEpoch);
	if ("AGGREGATE_CACHE" in env && env.AGGREGATE_CACHE) {
		const l2Requests: Request[] = [];
		// One object per aggregate host — a short list, never paginated in
		// practice, but honor cursors so growth cannot silently strand
		// stale snapshots.
		let cursor: string | undefined;
		do {
			const page = await env.AGGREGATE_CACHE.list({
				prefix: "aggregate-surface/v1/",
				...(cursor ? { cursor } : {}),
			});
			if (page.objects.length > 0) {
				l2Requests.push(
					...page.objects.map((object) =>
						aggregateL2RequestFromHash(object.key.split("/").at(-1)!),
					),
				);
				await env.AGGREGATE_CACHE.delete(
					page.objects.map((object) => object.key),
				);
				deleted += page.objects.length;
			}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
		do {
			const page = await env.AGGREGATE_CACHE.list({
				prefix: DISCOVERY_SHARD_PREFIX,
				...(cursor ? { cursor } : {}),
			});
			if (page.objects.length > 0) {
				await env.AGGREGATE_CACHE.delete(
					page.objects.map((object) => object.key),
				);
			}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
		if (typeof caches !== "undefined" && caches.default) {
			for (const request of l2Requests) {
				if (await caches.default.delete(request)) l2Deleted++;
			}
		}
	}
	const localEntries = aggregateSurfaceCache.size + internalToolCache.size;
	aggregateSurfaceCache.clear();
	internalToolCache.clear();
	return { deleted, l2Deleted, localEntries, activationEpoch };
}
