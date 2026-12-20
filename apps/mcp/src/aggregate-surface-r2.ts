import { emitAggregateCacheMetric } from "./aggregate-cache-metrics";
import { releaseReusedSurface } from "./aggregate-surface-cache";
import { AGGREGATE_SURFACE_R2_PREFIX } from "./aggregate-surface-cache-key";
import { writeAggregateL2 } from "./aggregate-surface-l2";
import {
	cancelSnapshotBody,
	readSnapshotBody,
	serializeAggregateSnapshot,
	toTierRead,
	type AggregateSnapshotEncoding,
	type AggregateTierRead,
	type AggregateTierReadOptions,
	type SerializedAggregateSnapshot,
} from "./aggregate-surface-snapshot";
import { compressCacheJsonStream } from "./lib/cache-compression";
import { hashAggregateCacheKey } from "./lib/cache-key-hash";
import {
	runCacheWrite,
	StepBudgetExceededError,
	withCacheReadBudget,
} from "./lib/step-budget";
import { contentFreeMcpException, createMcpLogger, mcpErrorCode } from "./log";

const log = createMcpLogger("mcp.router");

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
const AGGREGATE_R2_WRITE_RETRY_DELAY_MS = 1_000;
function aggregateR2Key(cacheKey: string): string {
	return `${AGGREGATE_SURFACE_R2_PREFIX}${hashAggregateCacheKey(cacheKey)}`;
}

type KnownR2Snapshot = { etag: string; cachedAt: number; generation?: string };
// The R2 version this isolate last read or wrote per key, so a revalidation
// can skip the head probe and still put conditionally on that etag. Cold
// heads took 0.8 to 2.2 s on 20 Dec 2026 (p50 about 0.1 s). A stale entry
// only makes the conditional put fail, which drops it.
const KNOWN_R2_SNAPSHOTS_MAX = 100;
const knownR2Snapshots = new Map<string, KnownR2Snapshot>();
function rememberR2Snapshot(r2Key: string, object: R2Object | null): void {
	knownR2Snapshots.delete(r2Key);
	if (!object) return;
	knownR2Snapshots.set(r2Key, {
		etag: object.etag,
		cachedAt: Number(object.customMetadata?.cachedAt),
		generation: object.customMetadata?.generation,
	});
	if (knownR2Snapshots.size > KNOWN_R2_SNAPSHOTS_MAX) {
		const oldest = knownR2Snapshots.keys().next().value;
		if (oldest !== undefined) knownR2Snapshots.delete(oldest);
	}
}
/** Test hook: forget every remembered R2 version. */
export function clearKnownAggregateR2Snapshots(): void {
	knownR2Snapshots.clear();
}
export async function readAggregateR2(
	env: CloudflareEnv,
	cacheKey: string,
	options: AggregateTierReadOptions = {},
): Promise<AggregateTierRead | null> {
	let abandoned = false;
	let promotionBody: ReadableStream<Uint8Array> | undefined;
	let promotionEncoding: AggregateSnapshotEncoding;
	try {
		const promoteToL2 =
			options.promoteToL2 &&
			typeof caches !== "undefined" &&
			Boolean(caches.default);
		if (!("AGGREGATE_CACHE" in env) || !env.AGGREGATE_CACHE) return null;
		const bucket = env.AGGREGATE_CACHE;
		const r2Key = aggregateR2Key(cacheKey);
		// Budgeted (get + body read together): this read also backs the
		// join-deadline and degraded-rebuild stale fallbacks, where an unbudgeted
		// R2 hang turned "serve stale instead of waiting" into a silent hang.
		const read = await withCacheReadBudget(
			"aggregate_r2_read",
			async () => {
				const obj = await bucket.get(r2Key);
				rememberR2Snapshot(r2Key, obj);
				if (!obj) return null;
				const isGzip =
					obj.customMetadata?.encoding === "gzip" ||
					obj.httpMetadata?.contentEncoding === "gzip";
				const canPromote =
					promoteToL2 &&
					obj.body &&
					obj.customMetadata?.generation &&
					Number.isFinite(Number(obj.customMetadata?.cachedAt));
				// L2 stores the same gzip bytes, so promotion copies them as read.
				if (isGzip) promotionEncoding = "gzip";
				const decode = (body: ReadableStream<Uint8Array>) =>
					isGzip ? body.pipeThrough(new DecompressionStream("gzip")) : body;
				if (
					canPromote &&
					options.reuse?.generation === obj.customMetadata?.generation
				)
					promotionBody = obj.body;
				return readSnapshotBody(
					{
						cachedAt: obj.customMetadata?.cachedAt,
						generation: obj.customMetadata?.generation,
						json: () => {
							if (!canPromote) {
								if (isGzip && obj.body) {
									return new Response(decode(obj.body)).json();
								}
								return obj.json();
							}
							const [parseBody, cacheBody] = obj.body.tee();
							promotionBody = cacheBody;
							return new Response(decode(parseBody)).json();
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
							encoding: promotionEncoding,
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
				// Cold heads outlast a short budget; the write is best-effort and
				// retried on the next revalidation, so a slow probe skips quietly.
				const readCurrent = async () => {
					const current = await withCacheReadBudget(
						"aggregate_r2_head",
						() => bucket.head(r2Key),
						cacheKey,
						"info",
						undefined, // This probe already occupies the request's write slot.
						"r2_head",
					);
					rememberR2Snapshot(r2Key, current);
					return knownR2Snapshots.get(r2Key) ?? null;
				};
				const alreadyPublished = (existing: KnownR2Snapshot | null) => {
					const cachedAt = existing?.cachedAt ?? Number.NaN;
					return (
						Number.isFinite(cachedAt) &&
						(cachedAt > snapshot.cachedAt ||
							(existing?.generation === snapshot.generation &&
								Date.now() - cachedAt < AGGREGATE_R2_REFRESH_MS))
					);
				};
				const existing = knownR2Snapshots.get(r2Key) ?? (await readCurrent());
				if (alreadyPublished(existing)) return;

				// Compress inside the lane so a queued write holds no gzip copy.
				const compressed = await compressCacheJsonStream(
					snapshot.body,
					snapshot.length,
				);
				const body = compressed ?? (await new Response(snapshot.body()).text());
				const putOptions: R2PutOptions = {
					onlyIf: existing
						? { etagMatches: existing.etag }
						: new Headers({ "If-None-Match": "*" }),
					httpMetadata: {
						contentType: "application/json",
						...(compressed ? { contentEncoding: "gzip" } : {}),
					},
					customMetadata: {
						cachedAt: String(snapshot.cachedAt),
						generation: snapshot.generation,
						...(compressed ? { encoding: "gzip" } : {}),
					},
				};
				// A failed condition means another isolate replaced the version we
				// knew; forget it so the next write reads the winner first.
				const put = async () =>
					rememberR2Snapshot(r2Key, await bucket.put(r2Key, body, putOptions));
				// R2 may throttle a same-key PUT before it checks the condition.
				// Inspect the winning write after the per-key rate limit window.
				try {
					await put();
				} catch (error) {
					if (mcpErrorCode(error) !== "10058") throw error;
					await new Promise<void>((resolve) =>
						setTimeout(resolve, AGGREGATE_R2_WRITE_RETRY_DELAY_MS),
					);
					const current = await readCurrent();
					if (alreadyPublished(current) || current?.etag !== existing?.etag)
						return;
					await put();
				}
			},
			{ ctx: options?.ctx, resource: cacheKey },
		);
	} catch (error) {
		if (error instanceof StepBudgetExceededError) return;
		log.warn("Aggregate cache write failed", {
			event: "aggregate.cache_write_failed",
			step: "r2",
			outcome: "unavailable",
			appSlug: rootSlug,
			errorCode: mcpErrorCode(error),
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
