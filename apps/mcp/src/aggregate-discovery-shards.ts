/**
 * Compact discovery shards for Connect's multi-organization catalog.
 *
 * Each selected organization's graph serializes to megabytes of snapshot, and
 * the whole selection to ~25 MB. Parsing those graphs in a request isolate so
 * that `discover.search` can rank names and descriptions crossed the 128 MB
 * isolate limit (Cloudflare 1102 on 26-27 Oct and 5 Nov 2026).
 *
 * Whenever a request builds an organization mount from a fresh (activation-
 * epoch fenced) graph, it also writes that mount's rows to R2 without input
 * or output schemas, templates or icons: everything discovery ranks and
 * authorizes, nothing it only needs to describe or execute a tool. A program
 * always reads these shards instead of the organization graphs. Describe,
 * execution and schema-bearing search fetch individual source rows after
 * pagination. Shard rows carry `_discoveryShard`; dispatch replaces them with
 * current definitions before authorization and execution.
 *
 * A schema sync rolls the activation epoch, which changes every shard key.
 * Missing shards are rebuilt one organization at a time in a separate
 * invocation (`refreshDiscoveryShards`). Every shard write also replaces that
 * mount's last shard under an epoch-free key, which purges keep. Until the new
 * shard exists Connect serves that previous shard; after a deploy every call
 * failed with "The discovery index is refreshing" for about five minutes
 * (4 Dec 2026). A mount with no readable shard is left out of the response,
 * which is marked degraded: on 8-11 Dec one previous-shard read past its
 * budget failed searches while nine other organizations' shards were already
 * loaded. Connect returns a retryable error only when no selected mount has a
 * readable shard.
 *
 * Shards of one selection are written together, so they age together. A shard
 * past its refresh age is still served (its epoch key fences tool contracts)
 * and the request names one organization to hydrate in the background, which
 * rewrites that shard. Hydrating every organization at once when all shards
 * expired crossed the memory limit on 6-7 Nov 2026.
 */
import type {
	AggregateAppEntry,
	AggregatedMcpSurface,
	InternalAppTool,
} from "./aggregate-types";
import {
	DISCOVERY_SHARD_LAST_PREFIX,
	DISCOVERY_SHARD_PREFIX,
	aggregateSurfaceCacheKey,
} from "./aggregate-surface-cache";
import { pruneExpiredCacheEntries } from "./lib/bounded-cache";
import { compressCacheJson } from "./lib/cache-compression";
import { hashAggregateCacheKey } from "./lib/cache-key-hash";
import {
	StepBudgetExceededError,
	withCacheReadBudget,
} from "./lib/step-budget";
import { contentFreeMcpException, createMcpLogger } from "./log";
import type { getApiClient } from "./lib/api-client";
import { filterAggregateAppsForCodeNamespaces } from "./codemode-targeting";

const log = createMcpLogger("mcp.router");

// Older workers still read v4 as JSON during a rolling deploy.
const DISCOVERY_SHARD_FORMAT = "discovery-shard-v5";
const LEGACY_DISCOVERY_SHARD_FORMAT = "discovery-shard-v4";
/** Past this age a shard is served and one organization is refreshed. */
export const DISCOVERY_SHARD_STALE_AFTER_MS = 3_600_000;
const DISCOVERY_SHARD_L1_TTL_MS = 120_000;
/** An unchanged graph seen by another isolate does not rewrite its shard. */
const DISCOVERY_SHARD_REFRESH_MS = 600_000;
const MAX_DISCOVERY_SHARD_L1_ENTRIES = 64;
/**
 * Rows the shard L1 retains across requests. A shard row serializes to about
 * 1.8 KB, so one ~21k-row Connect selection parses to tens of megabytes. An
 * entry-count bound alone let two selections (or one selection's current and
 * previous shards) stay resident together, and a 41 s Code Mode request in
 * that isolate ended `exceededMemory` on 14 Dec 2026. This keeps about one
 * selection warm; rows a running request still holds stay reusable through
 * `releasedDiscoveryShards` instead of being parsed a second time.
 */
export const MAX_DISCOVERY_SHARD_L1_ROWS = 24_000;
const EMPTY_INPUT_SCHEMA = { type: "object" } as const;

type DiscoveryShard = {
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
	discoveryShardCache.set(key, shard);
	let rows = 0;
	for (const cached of discoveryShardCache.values())
		rows += cached.tools.length;
	for (const [oldKey, oldest] of discoveryShardCache) {
		if (
			oldKey === key ||
			(rows <= MAX_DISCOVERY_SHARD_L1_ROWS &&
				discoveryShardCache.size <= MAX_DISCOVERY_SHARD_L1_ENTRIES)
		)
			break;
		discoveryShardCache.delete(oldKey);
		releasedDiscoveryShards.set(oldKey, new WeakRef(oldest));
		rows -= oldest.tools.length;
	}
	for (const [oldKey, ref] of releasedDiscoveryShards)
		if (!ref.deref()) releasedDiscoveryShards.delete(oldKey);
}
/** Shard keys whose organization this isolate is already refreshing. */
export const discoveryShardRefreshInFlight = new Set<string>();
/** Organization graphs this isolate already compiled, per shard key. */
const compiledShardSources = new WeakMap<object, string>();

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
	return lastShardKey(entry, DISCOVERY_SHARD_FORMAT);
}

function lastShardKey(entry: AggregateAppEntry, format: string): string {
	const { projection: _projection, ...mount } = entry;
	return `${DISCOVERY_SHARD_LAST_PREFIX}${hashAggregateCacheKey(
		aggregateSurfaceCacheKey([mount], format, "last"),
	)}`;
}

export function isDiscoveryShardTool(config: object | null | undefined) {
	return (
		(config as { _discoveryShard?: unknown } | null)?._discoveryShard === true
	);
}

/** Fetch one definition under its verified organization, never its graph. */
export async function loadDiscoveryToolDefinition(
	tool: InternalAppTool,
	entries: AggregateAppEntry[],
	client: Pick<ReturnType<typeof getApiClient>, "apps">,
): Promise<InternalAppTool> {
	const organizationId = tool.config?._multiOrgOrganizationId;
	const mounts = entries.filter(
		(entry) =>
			entry.organizationMount && entry.organizationId === organizationId,
	);
	if (typeof organizationId !== "string" || mounts.length !== 1) {
		throw new Error("Discovery schema has no unique organization mount");
	}
	const sourceAppId = tool.config?._sourceAppId;
	const sourceAppSlug = tool.config?._sourceAppSlug;
	const sourceToolId = tool.config?._discoverySourceToolId;
	if (
		typeof sourceAppId !== "string" ||
		typeof sourceAppSlug !== "string" ||
		typeof sourceToolId !== "string"
	) {
		throw new Error("Discovery schema has no source identity; search again");
	}
	const { results } = await client.apps.getBySlugsWithTools({
		apps: [
			{
				slug: sourceAppSlug,
				appId: sourceAppId,
				hostOrganizationId: organizationId,
				toolIds: [sourceToolId],
			},
		],
	});
	const full = results[0]?.tools.find(
		(row) => row.id === tool.id && row.toolId === sourceToolId,
	);
	if (!full || full.enabled === false || results[0]?.app?.id !== sourceAppId) {
		throw new Error("Discovery schema is unavailable; search again");
	}
	const { _discoveryShard, _discoverySourceToolId, ...mountConfig } =
		tool.config ?? {};
	// Only mount-owned routing survives the index. Execution uses the fresh
	// source configuration; indexed endpoint/payment hints never override it.
	const overrides = Object.fromEntries(
		Object.entries(mountConfig).filter(
			([key]) =>
				key.startsWith("_aggregate") ||
				key.startsWith("_source") ||
				key === "_multiOrgOrganizationId" ||
				key === "_forwardedQueryParams" ||
				key === "auth",
		),
	);
	return {
		...full,
		toolId: tool.toolId,
		title: tool.title,
		config: { ...full.config, ...overrides },
	} as InternalAppTool;
}

function compactTool(
	tool: InternalAppTool,
	schemaFree: boolean,
): InternalAppTool {
	const config = Object.fromEntries(
		Object.entries(tool.config ?? {}).filter(
			([key]) =>
				key.startsWith("_aggregate") ||
				key.startsWith("_source") ||
				[
					"_multiOrgOrganizationId",
					"_forwardedQueryParams",
					"auth",
					"transport",
					"endpoint",
					"method",
					"mcpToolName",
					"nativeDirect",
					"payment",
					"x-tedix/payment",
				].includes(key),
		),
	);
	const prefix = tool.config?._aggregateNamespace;
	const sourceToolId =
		typeof prefix === "string" && tool.toolId.startsWith(`${prefix}__`)
			? tool.toolId.slice(prefix.length + 2)
			: tool.toolId;
	return {
		...tool,
		inputSchema: EMPTY_INPUT_SCHEMA as InternalAppTool["inputSchema"],
		inputSchemaChars:
			tool.inputSchemaChars ??
			(!schemaFree && !isDiscoveryShardTool(tool.config)
				? JSON.stringify(tool.inputSchema).length
				: undefined),
		outputSchema: null,
		outputTemplate: null,
		icons: null,
		meta: Object.fromEntries(
			Object.entries(tool.meta ?? {}).filter(([key]) =>
				["source", "com.tedix/policy", "x-tedix/payment"].includes(key),
			),
		),
		toolCspDomains: undefined,
		config: {
			...config,
			_discoveryShard: true,
			_discoverySourceToolId: sourceToolId,
		},
	};
}

/** One shard serialization at a time per isolate, after the response. */
let shardWrites: Promise<void> = Promise.resolve();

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
	if (compiledShardSources.get(source) === key) return;
	compiledShardSources.set(source, key);
	const write = async () => {
		const existing = await bucket.head(key);
		const writtenAt = Number(existing?.customMetadata?.builtAt);
		if (Date.now() - writtenAt < DISCOVERY_SHARD_REFRESH_MS) return;
		const builtAt = Date.now();
		const body = JSON.stringify({
			tools: shard.tools.map((tool) =>
				compactTool(tool, entry.projection === "contract"),
			),
			toolScopes: shard.toolScopes,
		});
		const compressed = await compressCacheJson(body);
		const options = {
			httpMetadata: {
				contentType: "application/json",
				...(compressed ? { contentEncoding: "gzip" } : {}),
			},
			customMetadata: { builtAt: String(builtAt) },
		};
		await bucket.put(key, compressed ?? body, options);
		await bucket.put(
			discoveryShardLastR2Key(entry),
			compressed ?? body,
			options,
		);
		console.log(
			JSON.stringify({
				_cm: "aggregate",
				event: "discovery_shard_compiled",
				toolCount: shard.tools.length,
				bytes: body.length,
				storedBytes: compressed?.byteLength ?? new Blob([body]).size,
			}),
		);
	};
	const run = shardWrites.then(write).catch((error: unknown) => {
		compiledShardSources.delete(source);
		log.warn("Discovery shard write failed", {
			event: "aggregate.discovery_shard_write_failed",
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
	});
	shardWrites = run;
	ctx?.waitUntil(run);
}

async function readDiscoveryShard(
	bucket: R2Bucket,
	key: string,
	isAbandoned: () => boolean,
) {
	const now = Date.now();
	const cached = discoveryShardCache.get(key);
	if (cached && cached.expiresAt > now) return cached;
	const object = await bucket.get(key);
	if (!object) return null;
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
	const shard =
		object.httpMetadata?.contentEncoding === "gzip"
			? ((await new Response(
					object.body.pipeThrough(new DecompressionStream("gzip")),
				).json()) as DiscoveryShard)
			: await object.json<DiscoveryShard>();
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

async function readShardWithinBudget(
	env: CloudflareEnv,
	key: string,
	legacyPreviousKey?: string,
) {
	const bucket = env.AGGREGATE_CACHE;
	if (!bucket) return null;
	const cached = discoveryShardCache.get(key);
	if (cached && cached.expiresAt > Date.now()) return cached;
	const step = legacyPreviousKey
		? "aggregate_discovery_shard_last_read"
		: "aggregate_discovery_shard_read";
	let abandoned = false;
	try {
		return await withCacheReadBudget(step, async () => {
			const read = await readDiscoveryShard(bucket, key, () => abandoned);
			return read || abandoned || !legacyPreviousKey
				? read
				: readDiscoveryShard(bucket, legacyPreviousKey, () => abandoned);
		});
	} catch (error) {
		abandoned = true;
		if (!(error instanceof StepBudgetExceededError)) {
			log.warn(
				legacyPreviousKey
					? "Previous discovery shard read failed"
					: "Discovery shard read failed",
				{
					event: legacyPreviousKey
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

/**
 * Splits a Connect selection for a namespace-free discovery program: the
 * organization mounts serving `namespaces` are hydrated in full; every other
 * mount contributes its shard rows. When supplied, hydrateShard builds missing
 * shards sequentially, compacting each graph before loading the next. The
 * oldest shard past its refresh age is still served and
 * returned as `refresh`, for the caller to hydrate after the response (one
 * organization per request, one per isolate at a time). A mount without a
 * shard for this epoch serves its last shard and is returned in `rebuild`;
 * only a mount with neither readable shard is returned in `hydrate`, and the
 * result is then degraded. Connect serves the other mounts' rows and treats
 * a selection with no readable shard as a retryable index miss, never
 * permission to load the full catalog. Small catalogs use the same index path.
 */
export async function loadDiscoveryShards(
	env: CloudflareEnv,
	entries: AggregateAppEntry[],
	namespaces: Set<string>,
	activationEpoch: string,
	hydrateShard?: (entry: AggregateAppEntry) => Promise<AggregatedMcpSurface>,
): Promise<{
	hydrate: AggregateAppEntry[];
	rebuild: AggregateAppEntry[];
	refresh?: AggregateAppEntry;
	tools: InternalAppTool[];
	toolScopes: Record<string, string[]>;
	degraded?: boolean;
} | null> {
	const hydrate =
		namespaces.size > 0
			? filterAggregateAppsForCodeNamespaces(entries, namespaces)
			: [];
	const sharded = entries.filter((entry) => !hydrate.includes(entry));
	if (sharded.length === 0 || sharded.some((entry) => !entry.organizationMount))
		return null;
	// A slow R2 read must not discard another mount's current shard or skip
	// the previous shard for the affected mount.
	const reads = await Promise.all(
		sharded.map(async (entry) => {
			const current = await readShardWithinBudget(
				env,
				discoveryShardR2Key(entry, activationEpoch),
			);
			const previous =
				current || hydrateShard
					? null
					: await readShardWithinBudget(
							env,
							discoveryShardLastR2Key(entry),
							lastShardKey(entry, LEGACY_DISCOVERY_SHARD_FORMAT),
						);
			return { current, previous };
		}),
	);
	const missingCount = reads.filter(({ current }) => current === null).length;
	const shards: Array<(DiscoveryShard & { builtAt: number }) | null> =
		reads.map(({ current, previous }) => current ?? previous);
	const rebuild = sharded.filter((_, index) => reads[index]!.previous);
	// A cold epoch can miss every shard. Release each full graph before
	// loading the next instead of retaining all missing graphs in the root.
	let degraded = false;
	if (hydrateShard) {
		for (let index = 0; index < shards.length; index++) {
			if (shards[index]) continue;
			const surface = await hydrateShard(sharded[index]!);
			shards[index] = {
				tools: surface.tools.map((tool) =>
					compactTool(tool, sharded[index]!.projection === "contract"),
				),
				toolScopes: surface.toolScopes ?? {},
				builtAt: Date.now(),
			};
			degraded ||= surface.degraded === true;
			// Shard compilation queued by hydration also holds the full graph.
			await shardWrites;
		}
	}
	const present = shards.filter((shard) => shard !== null);
	degraded ||= present.length < shards.length;
	const tools = present.flatMap((shard) => shard.tools);
	const staleBefore = Date.now() - DISCOVERY_SHARD_STALE_AFTER_MS;
	let refresh: { entry: AggregateAppEntry; builtAt: number } | undefined;
	shards.forEach((shard, index) => {
		if (!shard || reads[index]!.previous || shard.builtAt > staleBefore) return;
		if (refresh && refresh.builtAt <= shard.builtAt) return;
		const entry = sharded[index]!;
		if (
			discoveryShardRefreshInFlight.has(
				discoveryShardR2Key(entry, activationEpoch),
			)
		)
			return;
		refresh = { entry, builtAt: shard.builtAt };
	});
	console.log(
		JSON.stringify({
			_cm: "aggregate",
			event: missingCount ? "discovery_shard_partial" : "discovery_shard_hit",
			shardCount: shards.length - missingCount,
			missingCount,
			previousCount: rebuild.length,
			rebuiltCount: hydrateShard ? missingCount : 0,
			hydratedCount: hydrate.length,
			toolCount: tools.length,
			...(refresh ? { refreshSlug: refresh.entry.slug } : {}),
		}),
	);
	return {
		hydrate: [
			...hydrate,
			...sharded.filter((_, index) => shards[index] === null),
		],
		rebuild,
		...(refresh ? { refresh: refresh.entry } : {}),
		tools,
		degraded,
		toolScopes: Object.assign({}, ...present.map((shard) => shard.toolScopes)),
	};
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
			await shardWrites;
		} catch (error) {
			log.warn("Discovery shard refresh failed", {
				event: "aggregate.discovery_shard_refresh_failed",
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			});
		}
	}
}

/** One rebuild call per isolate at a time; one per shard key in flight. */
let shardRefreshes: Promise<unknown> = Promise.resolve();

export function refreshDiscoveryShards(
	input: DiscoveryShardRebuild,
	ctx: Pick<ExecutionContext, "waitUntil"> & { exports?: unknown },
	hydrateInProcess: (entry: AggregateAppEntry) => Promise<unknown>,
): void {
	const keys = new Map<AggregateAppEntry, string>();
	for (const entry of input.entries) {
		const key = discoveryShardR2Key(entry, input.activationEpoch);
		if (discoveryShardRefreshInFlight.has(key)) continue;
		discoveryShardRefreshInFlight.add(key);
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
	const run = shardRefreshes
		.then(() =>
			rebuilder
				? rebuilder.rebuild({ ...input, entries })
				: rebuildDiscoveryShards(entries, hydrateInProcess),
		)
		.catch((error: unknown) => {
			log.warn("Discovery shard rebuild failed", {
				event: "aggregate.discovery_shard_rebuild_failed",
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			});
		})
		.finally(() => {
			for (const key of keys.values())
				discoveryShardRefreshInFlight.delete(key);
		});
	shardRefreshes = run;
	ctx.waitUntil(run);
}
