import {
	AGGREGATE_L2_HARD_TTL_MS,
	releaseReusedSurface,
} from "./aggregate-surface-cache";
import { aggregateL2RequestFromHash } from "./aggregate-surface-cache-key";
import {
	cancelSnapshotBody,
	readSnapshotBody,
	toTierRead,
	type AggregateSnapshotEncoding,
	type AggregateTierRead,
	type AggregateTierReadOptions,
	type SerializedAggregateSnapshot,
} from "./aggregate-surface-snapshot";
import { hashAggregateCacheKey } from "./lib/cache-key-hash";
import {
	CACHE_TIER_BUDGET_MS,
	runCacheWrite,
	StepBudgetExceededError,
	withCacheReadBudget,
} from "./lib/step-budget";
import { contentFreeMcpException, createMcpLogger } from "./log";
import { requestPhaseTimings } from "./mcp/phase-timings";
const log = createMcpLogger("mcp.router");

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
const AGGREGATE_L2_HARD_TTL_SECONDS = AGGREGATE_L2_HARD_TTL_MS / 1000;
const AGGREGATE_CACHED_AT_HEADER = "X-Tedix-Aggregate-Cached-At";
const AGGREGATE_GENERATION_HEADER = "X-Tedix-Aggregate-Generation";
// L2 bodies are gzip, as in R2. A root snapshot is ~25 MB of JSON; streaming it
// uncompressed out of the Cache API took over the 2.5 s read budget while the
// gzip R2 copy of the same snapshot read and parsed in 0.6 s (18 Dec 2026).
// A custom header keeps the runtime from decoding or re-encoding the bytes.
const AGGREGATE_ENCODING_HEADER = "X-Tedix-Aggregate-Encoding";
/** Longest an L2 read may run while each of its stages finishes in budget. */
const AGGREGATE_L2_READ_MAX_MS = 2 * CACHE_TIER_BUDGET_MS;
/**
 * Pre-tool time an L2 read leaves for the R2 fallback. A 5 s L2 read of a
 * 1.1 MB gzip snapshot outlived the 4 s pre-tool deadline, while R2 read and
 * parsed the same snapshot in 0.4 s right after it (20 Dec 2026).
 */
const AGGREGATE_L2_FALLBACK_RESERVE_MS = 1_000;
/**
 * Shortest L2 read worth starting. Below it the request goes straight to R2:
 * a read left 1 ms before the reserve tripped its budget at once and logged an
 * error-level `step_budget.exceeded` (trace 0cc107092e0d3f258c5c040aa7ba5ea5,
 * 21 Dec 2026).
 */
const AGGREGATE_L2_MIN_READ_MS = 250;

function aggregateL2Request(cacheKey: string): Request {
	return aggregateL2RequestFromHash(hashAggregateCacheKey(cacheKey));
}

/**
 * Decode a snapshot body read in full. Each step runs in the runtime, not in
 * a JavaScript pump that needs the isolate for every chunk: on a busy isolate
 * the streamed 1.1 MB body was still arriving after 5 s (20 Dec 2026).
 * Parsing waits for `isAbandoned`, so a late read never builds the graph.
 */
async function decodeSnapshotBody(
	bytes: ArrayBuffer,
	gzip: boolean,
	isAbandoned: () => boolean,
): Promise<unknown> {
	const text = gzip
		? await new Response(
				new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")),
			).text()
		: new TextDecoder().decode(bytes);
	return isAbandoned() ? undefined : JSON.parse(text);
}

export async function readAggregateL2(
	cacheKey: string,
	options: AggregateTierReadOptions = {},
): Promise<AggregateTierRead | null> {
	// A budget trip stops waiting but cannot cancel the read. Without this flag
	// the abandoned read went on to parse the snapshot while the caller built a
	// second copy on the next tier.
	let abandoned = false;
	let phase: "match" | "body" | "decode" | undefined;
	let payloadBytes: number | undefined;
	let lastProgressAt: number | undefined;
	// Each finished stage (match, body, decode) gives the next one a fresh
	// budget, up to this ceiling, which never reaches into the time the R2
	// fallback needs before the pre-tool deadline.
	const preToolMs = options.ctx
		? requestPhaseTimings(options.ctx).preToolBudgetMs(
				AGGREGATE_L2_FALLBACK_RESERVE_MS,
			)
		: undefined;
	const maxMs = Math.min(
		AGGREGATE_L2_READ_MAX_MS,
		preToolMs ?? AGGREGATE_L2_READ_MAX_MS,
	);
	try {
		if (typeof caches === "undefined" || !caches.default) return null;
		if (maxMs < AGGREGATE_L2_MIN_READ_MS) {
			log.info("Aggregate Cache API read skipped near the pre-tool deadline", {
				event: "aggregate.l2_read_skipped",
				step: "l2",
				reason: "pre_tool_deadline",
				budgetMs: maxMs,
				outcome: "unavailable",
			});
			return null;
		}
		// Budgeted (match, body and decode together): an unbudgeted Cache API
		// hang here sits at the top of the shared aggregate load — the
		// silent-hang class in `docs/engineering/mcp/runtime.md`. A trip emits
		// the diagnosis line and fails open to the next tier.
		const read = await withCacheReadBudget(
			"aggregate_l2_read",
			async () => {
				phase = "match";
				const hit = await caches.default.match(aggregateL2Request(cacheKey));
				if (!hit) return null;
				lastProgressAt = Date.now();
				const contentLength = Number(hit.headers.get("Content-Length"));
				if (contentLength > 0) payloadBytes = contentLength;
				return readSnapshotBody(
					{
						cachedAt: hit.headers.get(AGGREGATE_CACHED_AT_HEADER),
						generation: hit.headers.get(AGGREGATE_GENERATION_HEADER),
						json: async () => {
							phase = "body";
							const bytes = await hit.arrayBuffer();
							payloadBytes = bytes.byteLength;
							lastProgressAt = Date.now();
							if (abandoned) return undefined;
							phase = "decode";
							return decodeSnapshotBody(
								bytes,
								hit.headers.get(AGGREGATE_ENCODING_HEADER) === "gzip",
								() => abandoned,
							);
						},
						cancel: () => hit.body?.cancel(),
					},
					options.reuse,
					() => abandoned,
					releaseReusedSurface(cacheKey, options.reuse),
				);
			},
			cacheKey,
			// A read capped by the pre-tool deadline is expected to trip
			// sometimes; it fails open to R2, so it is not an error.
			maxMs < AGGREGATE_L2_READ_MAX_MS ? "warn" : undefined,
			options.ctx,
			"read",
			{ lastProgressAt: () => lastProgressAt, maxMs },
			Math.min(CACHE_TIER_BUDGET_MS, maxMs),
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
					payloadBytes,
					budgetMs: maxMs,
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
/**
 * The gzip bytes L2 already holds for this generation. Most rebuilds change
 * nothing, and compressing a root snapshot again takes about 0.4 s of CPU on
 * the thread that serves every other request in the isolate.
 */
async function storedSnapshotBytes(
	cacheKey: string,
	generation: string,
): Promise<ArrayBuffer | null> {
	try {
		const hit = await caches.default.match(aggregateL2Request(cacheKey));
		if (!hit) return null;
		if (
			hit.headers.get(AGGREGATE_GENERATION_HEADER) === generation &&
			hit.headers.get(AGGREGATE_ENCODING_HEADER) === "gzip"
		) {
			const bytes = await hit.arrayBuffer();
			console.log(JSON.stringify({ _cm: "aggregate", event: "l2_copied" }));
			return bytes;
		}
		cancelSnapshotBody(() => hit.body?.cancel());
	} catch {
		// Fall back to compressing the snapshot.
	}
	return null;
}

export async function writeAggregateL2(
	cacheKey: string,
	snapshot: Pick<SerializedAggregateSnapshot, "generation" | "cachedAt"> & {
		/** A ready stream may be a teed branch, which buffers until read. */
		body: ReadableStream<Uint8Array> | SerializedAggregateSnapshot["body"];
		/** How `body` is already encoded; plain JSON is compressed here. */
		encoding?: AggregateSnapshotEncoding;
	},
	ctx?: object,
	/** A rebuild whose L2 entry may already hold the same generation. */
	rebuild = false,
): Promise<void> {
	try {
		if (typeof caches === "undefined" || !caches.default) return;
		await runCacheWrite(
			"aggregate_l2_write",
			async () => {
				const stored = rebuild
					? await storedSnapshotBytes(cacheKey, snapshot.generation)
					: null;
				const body =
					stored ??
					(typeof snapshot.body === "function"
						? snapshot.body()
						: snapshot.body);
				const gzip =
					stored !== null ||
					snapshot.encoding === "gzip" ||
					typeof CompressionStream !== "undefined";
				return caches.default.put(
					aggregateL2Request(cacheKey),
					new Response(
						gzip &&
							snapshot.encoding !== "gzip" &&
							body instanceof ReadableStream
							? body.pipeThrough(new CompressionStream("gzip"))
							: body,
						{
							headers: {
								"Content-Type": gzip
									? "application/octet-stream"
									: "application/json",
								"Cache-Control": `max-age=${AGGREGATE_L2_HARD_TTL_SECONDS}`,
								[AGGREGATE_CACHED_AT_HEADER]: String(snapshot.cachedAt),
								[AGGREGATE_GENERATION_HEADER]: snapshot.generation,
								...(gzip ? { [AGGREGATE_ENCODING_HEADER]: "gzip" } : {}),
							},
						},
					),
				);
			},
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
