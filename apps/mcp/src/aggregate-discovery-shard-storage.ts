import { compactDiscoveryShardTool } from "./aggregate-discovery-shard-build";
import {
	DISCOVERY_SHARD_LAST_PREFIX,
	DISCOVERY_SHARD_PREFIX,
	aggregateSurfaceCacheKey,
} from "./aggregate-surface-cache-key";
import { streamJsonPieces } from "./aggregate-surface-snapshot";
import type { AggregateAppEntry, InternalAppTool } from "./aggregate-types";
import { pruneExpiredCacheEntries } from "./lib/bounded-cache";
import { hashAggregateCacheKey } from "./lib/cache-key-hash";
import { retryAbandonedLoad } from "./lib/request-owned-load";
import {
	CACHE_TIER_BUDGET_MS,
	StepBudgetExceededError,
	withCacheReadBudget,
} from "./lib/step-budget";
import { contentFreeMcpException, createMcpLogger } from "./log";

const log = createMcpLogger("mcp.router");

const DISCOVERY_SHARD_FORMAT = "discovery-shard-v5";
const DISCOVERY_SHARD_L1_TTL_MS = 120_000;
/** An unchanged graph seen by another isolate does not rewrite its shard. */
const DISCOVERY_SHARD_REFRESH_MS = 600_000;
const MAX_DISCOVERY_SHARD_L1_ENTRIES = 64;
/**
 * Longest a shard read may run while each stage (get, body, decode) finishes
 * within its own budget. A slow read only costs a rebuild, which takes far
 * longer, so a shard that is still arriving is worth waiting for.
 */
const DISCOVERY_SHARD_READ_MAX_MS = 2 * CACHE_TIER_BUDGET_MS;
/**
 * Rows the shard L1 retains across requests. A shard row serializes to about
 * 1.8 KB, so one ~21k-row Connect selection parses to tens of megabytes. An
 * entry-count bound alone let two selections (or one selection's current and
 * previous shards) stay resident together, and a 41 s Code Mode request in
 * that isolate ended `exceededMemory` on 14 Dec 2026. Keep a few mounts
 * warm rather than a whole selection alongside the next request's catalog.
 */
export const MAX_DISCOVERY_SHARD_L1_ROWS = 8_000;

export type DiscoveryShard = {
	tools: InternalAppTool[];
	toolScopes: Record<string, string[]>;
};
type CachedDiscoveryShard = DiscoveryShard & {
	builtAt: number;
	expiresAt: number;
};

/** Parsed shards per R2 key; rows are shared so catalog projections are reused. */
export const discoveryShardCache = new Map<string, CachedDiscoveryShard>();
/** Shards evicted from the L1 that an in-flight request may still hold. */
const releasedDiscoveryShards = new Map<
	string,
	WeakRef<CachedDiscoveryShard>
>();

function retainDiscoveryShard(key: string, shard: CachedDiscoveryShard): void {
	releasedDiscoveryShards.delete(key);
	discoveryShardCache.delete(key);
	if (shard.tools.length > MAX_DISCOVERY_SHARD_L1_ROWS) return;
	discoveryShardCache.set(key, shard);
	let rows = 0;
	for (const cached of discoveryShardCache.values())
		rows += cached.tools.length;
	for (const [oldKey, oldest] of discoveryShardCache) {
		if (
			rows <= MAX_DISCOVERY_SHARD_L1_ROWS &&
			discoveryShardCache.size <= MAX_DISCOVERY_SHARD_L1_ENTRIES
		)
			break;
		discoveryShardCache.delete(oldKey);
		releasedDiscoveryShards.set(oldKey, new WeakRef(oldest));
		rows -= oldest.tools.length;
	}
	for (const [oldKey, ref] of releasedDiscoveryShards)
		if (!ref.deref()) releasedDiscoveryShards.delete(oldKey);
}

export function discoveryShardR2Key(
	entry: AggregateAppEntry,
	activationEpoch: string,
): string {
	const { projection: _projection, ...mount } = entry;
	return `${DISCOVERY_SHARD_PREFIX}${hashAggregateCacheKey(
		aggregateSurfaceCacheKey([mount], DISCOVERY_SHARD_FORMAT, activationEpoch),
	)}`;
}

/** The mount's most recently written shard, kept across epochs and purges. */
export function discoveryShardLastR2Key(entry: AggregateAppEntry): string {
	const { projection: _projection, slug, ...mount } = entry;
	// Preserve the deployed v5 key byte for byte. Adding or dropping even a
	// null field in aggregateSurfaceCacheKey used to orphan every last shard.
	// Include actual mount overrides so restricted selections stay distinct.
	const fingerprint = JSON.stringify({
		formatFingerprint: DISCOVERY_SHARD_FORMAT,
		activationEpoch: "last",
		entries: [
			{
				slug,
				appId: null,
				hostOrganizationId: null,
				organizationId: null,
				prefix: null,
				organizationMount: false,
				cmsSite: null,
				tenantMcpBinding: null,
				connectionProviderId: null,
				connectionInstanceId: null,
				inheritedAccountDefault: false,
				connectionScope: null,
				connectionScopes: null,
				endpointPrefixes: null,
				toolIds: null,
				readOnly: null,
				forwardedQueryParams: null,
				...mount,
			},
		],
	});
	return `${DISCOVERY_SHARD_LAST_PREFIX}${hashAggregateCacheKey(fingerprint)}`;
}

/** Organization graphs this isolate already compiled, per shard key. */
const compiledShardSources = new WeakMap<
	object,
	{ key: string; expiresAt: number }
>();
/** One shard serialization at a time per isolate, after the response. */
let shardWrites: Promise<void> = Promise.resolve();

export function pendingDiscoveryShardWrites(): Promise<void> {
	const previous = shardWrites;
	return retryAbandonedLoad(
		() => previous,
		async () => {},
	);
}

function* shardJsonPieces(
	shard: DiscoveryShard,
	schemaFree: boolean,
): Generator<string> {
	yield '{"tools":[';
	for (const [index, tool] of shard.tools.entries()) {
		yield (
			(index ? "," : "") +
			JSON.stringify(compactDiscoveryShardTool(tool, schemaFree))
		);
	}
	yield '],"toolScopes":{';
	let separator = "";
	for (const [id, scopes] of Object.entries(shard.toolScopes)) {
		yield `${separator}${JSON.stringify(id)}:${JSON.stringify(scopes)}`;
		separator = ",";
	}
	yield "}}";
}

/**
 * Queues one organization mount's shard unless this isolate already queued it
 * from the same graph object (L1 keeps that object while it is unchanged).
 * The write runs after the response, one mount at a time, and is skipped when
 * another isolate wrote this shard recently: a cold isolate already holds
 * every organization graph, and serializing all of them at once beside those
 * graphs crossed the memory limit on the first deploy (5 Nov 2026).
 */
export function compileDiscoveryShard(
	env: CloudflareEnv,
	entry: AggregateAppEntry,
	activationEpoch: string,
	source: object,
	shard: DiscoveryShard,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): void {
	if (!("AGGREGATE_CACHE" in env) || !env.AGGREGATE_CACHE) return;
	const bucket = env.AGGREGATE_CACHE;
	const key = discoveryShardR2Key(entry, activationEpoch);
	const compiled = compiledShardSources.get(source);
	if (compiled?.key === key && compiled.expiresAt > Date.now()) return;
	// A cancelled request may never run its completion handler.
	const queued = { key, expiresAt: Date.now() + 30_000 };
	compiledShardSources.set(source, queued);
	const write = async () => {
		const existing = await bucket.head(key);
		const writtenAt = Number(existing?.customMetadata?.builtAt);
		if (Date.now() - writtenAt < DISCOVERY_SHARD_REFRESH_MS) return;
		const builtAt = Date.now();
		// Both keys need the same known-length R2 body. Buffer only the gzip
		// output; compact rows and encode their JSON one chunk at a time.
		const json = streamJsonPieces(
			shardJsonPieces(shard, entry.projection === "contract"),
		);
		const compressed = await new Response(
			json.pipeThrough(new CompressionStream("gzip")),
		).arrayBuffer();
		const options = {
			httpMetadata: {
				contentType: "application/json",
				contentEncoding: "gzip",
			},
			customMetadata: { builtAt: String(builtAt) },
		};
		await bucket.put(key, compressed, options);
		await bucket.put(discoveryShardLastR2Key(entry), compressed, options);
		console.log(
			JSON.stringify({
				_cm: "aggregate",
				event: "discovery_shard_compiled",
				toolCount: shard.tools.length,
				storedBytes: compressed.byteLength,
			}),
		);
	};
	const run = pendingDiscoveryShardWrites()
		.then(write)
		.then(
			() => {
				queued.expiresAt = Infinity;
			},
			(error: unknown) => {
				if (compiledShardSources.get(source) === queued)
					compiledShardSources.delete(source);
				log.warn("Discovery shard write failed", {
					event: "aggregate.discovery_shard_write_failed",
					outcome: "unavailable",
					error: contentFreeMcpException(error),
				});
			},
		);
	shardWrites = run;
	ctx?.waitUntil(run);
}

/**
 * Decode a shard body read in full. Piping the R2 stream through a JavaScript
 * consumer needs the isolate for every chunk; on a busy isolate the body was
 * still arriving after 2.5 s. Buffering and decoding run in the runtime.
 */
async function decodeShardBody(
	bytes: ArrayBuffer,
	gzip: boolean,
	isAbandoned: () => boolean,
): Promise<DiscoveryShard | undefined> {
	const text = gzip
		? await new Response(
				new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")),
			).text()
		: new TextDecoder().decode(bytes);
	return isAbandoned() ? undefined : (JSON.parse(text) as DiscoveryShard);
}

async function readDiscoveryShard(
	bucket: R2Bucket,
	key: string,
	isAbandoned: () => boolean,
	markProgress: () => void,
) {
	const now = Date.now();
	const cached = discoveryShardCache.get(key);
	if (cached && cached.expiresAt > now) return cached;
	const object = await bucket.get(key);
	if (!object) return null;
	markProgress();
	if (isAbandoned()) {
		void object.body?.cancel().catch(() => {});
		return null;
	}
	const builtAt = Number(object.customMetadata?.builtAt);
	const reusable = cached ?? releasedDiscoveryShards.get(key)?.deref();
	if (reusable?.builtAt === builtAt) {
		await object.body?.cancel();
		reusable.expiresAt = now + DISCOVERY_SHARD_L1_TTL_MS;
		retainDiscoveryShard(key, reusable);
		return reusable;
	}
	const bytes = await object.arrayBuffer();
	markProgress();
	if (isAbandoned()) return null;
	const shard = await decodeShardBody(
		bytes,
		object.httpMetadata?.contentEncoding === "gzip",
		isAbandoned,
	);
	if (isAbandoned()) return null;
	if (!Array.isArray(shard?.tools)) return null;
	// Expired entries stay reusable for one more L1 window (same builtAt skips
	// the parse above); beyond that they only hold heap.
	pruneExpiredCacheEntries(
		discoveryShardCache,
		now - DISCOVERY_SHARD_L1_TTL_MS,
	);
	const parsed = {
		tools: shard.tools,
		toolScopes: shard.toolScopes ?? {},
		builtAt,
		expiresAt: now + DISCOVERY_SHARD_L1_TTL_MS,
	};
	retainDiscoveryShard(key, parsed);
	return parsed;
}

/** False only when R2 confirms the shard is missing; any doubt reads it. */
export async function probeDiscoveryShard(
	env: CloudflareEnv,
	key: string,
): Promise<boolean> {
	const bucket = env.AGGREGATE_CACHE;
	if (!bucket || discoveryShardCache.has(key)) return true;
	try {
		return (
			(await withCacheReadBudget(
				"aggregate_discovery_shard_probe",
				() => bucket.head(key),
				key,
				"info",
			)) !== null
		);
	} catch {
		return true;
	}
}

export async function readShardWithinBudget(
	env: CloudflareEnv,
	key: string,
	previous = false,
) {
	const bucket = env.AGGREGATE_CACHE;
	if (!bucket) return null;
	const cached = discoveryShardCache.get(key);
	if (cached && cached.expiresAt > Date.now()) return cached;
	const step = previous
		? "aggregate_discovery_shard_last_read"
		: "aggregate_discovery_shard_read";
	let abandoned = false;
	let lastProgressAt: number | undefined;
	try {
		// A trip falls through to the previous shard or a rebuild, so it is
		// expected degradation, not an error.
		return await withCacheReadBudget(
			step,
			() =>
				readDiscoveryShard(
					bucket,
					key,
					() => abandoned,
					() => {
						lastProgressAt = Date.now();
					},
				),
			key,
			"warn",
			undefined,
			"read",
			{
				lastProgressAt: () => lastProgressAt,
				maxMs: DISCOVERY_SHARD_READ_MAX_MS,
			},
		);
	} catch (error) {
		abandoned = true;
		if (!(error instanceof StepBudgetExceededError)) {
			log.warn(
				previous
					? "Previous discovery shard read failed"
					: "Discovery shard read failed",
				{
					event: previous
						? "aggregate.discovery_shard_last_read_failed"
						: "aggregate.discovery_shard_read_failed",
					outcome: "unavailable",
					error: contentFreeMcpException(error),
				},
			);
		}
		return null;
	}
}
