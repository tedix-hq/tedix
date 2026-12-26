import { compactDiscoveryShardTool } from "./aggregate-discovery-shard-build";
import { isDiscoveryShardRefreshing } from "./aggregate-discovery-shard-refresh";
import {
	discoveryShardLastR2Key,
	discoveryShardR2Key,
	pendingDiscoveryShardWrites,
	probeDiscoveryShard,
	readShardWithinBudget,
	type DiscoveryShard,
} from "./aggregate-discovery-shard-storage";
import type {
	AggregateAppEntry,
	AggregatedMcpSurface,
	InternalAppTool,
} from "./aggregate-types";
import { filterAggregateAppsForCodeNamespaces } from "./codemode-targeting";
import type { getApiClient } from "./lib/api-client";
import { mapWithConcurrency } from "./mcp/skill-cache";

/** Past this age a shard is served and one organization is refreshed. */
const DISCOVERY_SHARD_STALE_AFTER_MS = 3_600_000;

/**
 * Load compact rows for Connect discovery. Parsing every selected
 * organization's full graph for ranking crossed the isolate memory limit.
 *
 * Mounts serving `namespaces` are returned in `hydrate` for full loading.
 * Otherwise a mount serves its current shard, or its last shard while the
 * current one is rebuilt. When supplied, `hydrateShard` builds missing shards
 * sequentially instead, compacting each graph before loading the next.
 * A mount without a readable shard degrades the result. The caller treats a
 * selection without any readable shard as a retryable index miss.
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
	mountReadCount: number;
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
	// Limit simultaneous decompression/JSON buffers on a cold multi-mount read.
	// A new epoch usually has no shard for any mount yet. After the first miss,
	// ask for the other mounts together while the first previous shard loads,
	// instead of one missed read after another. A probe reads no body.
	let started = 0;
	let probes: Map<AggregateAppEntry, Promise<boolean>> | undefined;
	const reads = await mapWithConcurrency(sharded, 2, async (entry) => {
		started++;
		const known = await probes?.get(entry);
		const current =
			known === false
				? null
				: await readShardWithinBudget(
						env,
						discoveryShardR2Key(entry, activationEpoch),
					);
		if (current || hydrateShard) return { current, previous: null };
		probes ??= new Map(
			sharded
				.slice(started)
				.map((next) => [
					next,
					probeDiscoveryShard(env, discoveryShardR2Key(next, activationEpoch)),
				]),
		);
		return {
			current,
			previous: await readShardWithinBudget(
				env,
				discoveryShardLastR2Key(entry),
				true,
			),
		};
	});
	const missingCount = reads.filter(({ current }) => current === null).length;
	const shards: Array<(DiscoveryShard & { builtAt: number }) | null> =
		reads.map(({ current, previous }) => current ?? previous);
	const rebuild = sharded.filter((_, index) => reads[index]!.previous);
	const currentCount = shards.length - missingCount;
	const mountReadCount = currentCount + rebuild.length;
	// A cold epoch can miss every shard. Release each full graph before
	// loading the next instead of retaining all missing graphs in the root.
	let degraded = false;
	if (hydrateShard) {
		for (let index = 0; index < shards.length; index++) {
			if (shards[index]) continue;
			const surface = await hydrateShard(sharded[index]!);
			shards[index] = {
				tools: surface.tools.map((tool) =>
					compactDiscoveryShardTool(
						tool,
						sharded[index]!.projection === "contract",
					),
				),
				toolScopes: surface.toolScopes ?? {},
				builtAt: Date.now(),
			};
			degraded ||= surface.degraded === true;
			// Shard compilation queued by hydration also holds the full graph.
			await pendingDiscoveryShardWrites();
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
		if (isDiscoveryShardRefreshing(entry, activationEpoch)) return;
		refresh = { entry, builtAt: shard.builtAt };
	});
	console.log(
		JSON.stringify({
			_cm: "aggregate",
			event: missingCount ? "discovery_shard_partial" : "discovery_shard_hit",
			shardCount: currentCount,
			mountReadCount,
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
		mountReadCount,
		tools,
		degraded,
		toolScopes: Object.assign({}, ...present.map((shard) => shard.toolScopes)),
	};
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
