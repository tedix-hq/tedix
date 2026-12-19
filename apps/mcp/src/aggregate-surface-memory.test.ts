import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type {
	AggregateAppEntry,
	AggregatedMcpSurface,
} from "./aggregate-types";
import { selectDiscoveryMounts } from "./codemode-targeting";

const { resolveUpstreamToolsInternally } = vi.hoisted(() => ({
	resolveUpstreamToolsInternally: vi.fn(),
}));

vi.mock("./aggregate-internal-tools", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("./aggregate-internal-tools")>();
	return { ...actual, resolveUpstreamToolsInternally };
});
vi.mock("./aggregate-prefetch", () => ({
	prefetchAggregateEntries: vi.fn(async () => undefined),
}));

import {
	toInternalResolveResult,
	internalToolCache,
} from "./aggregate-internal-tools";
import { discoverAggregateEntry } from "./aggregate-discover";
import { loadGatewayToolDefinition } from "./aggregate-gateway-index";
import {
	aggregateRevalidateInFlight,
	deferAggregateRevalidation,
} from "./aggregate-revalidation";
import { aggregateAndPrefixTools } from "./aggregate-surface";
import {
	aggregateSurfaceCache,
	aggregateSurfaceInFlight,
	AGGREGATE_SURFACE_CACHE_TTL_MS,
	MAX_AGGREGATE_SURFACE_RETAINED_ROWS,
	rememberAggregateSurface,
} from "./aggregate-surface-cache";
import { serializeAggregateSnapshot } from "./aggregate-surface-snapshot";
import { writeAggregateR2 } from "./aggregate-surface-r2";
import {
	loadDiscoveryShards,
	loadDiscoveryToolDefinition,
} from "./aggregate-discovery-shard-lookup";
import { refreshDiscoveryShards } from "./aggregate-discovery-shard-refresh";
import {
	discoveryShardCache,
	discoveryShardLastR2Key,
	discoveryShardR2Key,
	MAX_DISCOVERY_SHARD_L1_ROWS,
} from "./aggregate-discovery-shard-storage";
import { DiscoveryShardRebuildEntrypoint } from "./discovery-shard-rebuild";
import { hashAggregateCacheKey } from "./lib/cache-key-hash";
import { CACHE_TIER_BUDGET_MS } from "./lib/step-budget";

type StoredResponse = { body: ArrayBuffer; headers: [string, string][] };

/** Workers Cache API stand-in that keeps the stored bytes. */
function createColoCache() {
	const store = new Map<string, StoredResponse>();
	const cache = {
		match: vi.fn(async (request: Request) => {
			const stored = store.get(request.url);
			if (!stored) return undefined;
			return new Response(stored.body, { headers: stored.headers });
		}),
		put: vi.fn(async (request: Request, response: Response) => {
			store.set(request.url, {
				body: await response.arrayBuffer(),
				headers: [...response.headers.entries()],
			});
		}),
		delete: vi.fn(async (request: Request) => store.delete(request.url)),
	};
	return { cache, store };
}

function createR2() {
	const objects = new Map<
		string,
		{
			body: string | ArrayBuffer;
			customMetadata?: Record<string, string>;
			httpMetadata?: { contentEncoding?: string };
		}
	>();
	return {
		objects,
		bucket: {
			get: vi.fn(async (key: string) => {
				const object = objects.get(key);
				if (!object) return null;
				const response = new Response(object.body);
				return {
					customMetadata: object.customMetadata,
					httpMetadata: object.httpMetadata,
					body: response.body,
					json: () => response.json(),
				};
			}),
			head: vi.fn(async (key: string) => {
				const object = objects.get(key);
				return object ? { customMetadata: object.customMetadata } : null;
			}),
			put: vi.fn(
				async (
					key: string,
					body: string | ArrayBuffer,
					options?: {
						onlyIf?: R2PutOptions["onlyIf"];
						customMetadata?: Record<string, string>;
						httpMetadata?: { contentEncoding?: string };
					},
				) => {
					objects.set(key, { body, ...options });
				},
			),
		},
	};
}

function sourceApp(toolIds: string[]) {
	return toInternalResolveResult("source", {
		app: {
			id: "source-app",
			slug: "source",
			organizationId: "org-test",
			metadata: null,
		},
		tools: toolIds.map((toolId) => ({
			id: `row-${toolId}`,
			toolId,
			title: toolId,
			toolTypeId: "rpc",
			enabled: true,
			inputSchema: {
				type: "object",
				properties: { id: { type: "string" } },
			},
			config: { endpoint: "apps/get" },
		})),
		catalogResources: [],
		catalogResourceTemplates: [],
	} as never);
}

const activation = { value: "epoch-memory", cacheable: true };

describe("aggregate snapshot memory", () => {
	let colo: ReturnType<typeof createColoCache>;
	let r2: ReturnType<typeof createR2>;
	let env: CloudflareEnv;
	let pending: Promise<unknown>[];
	let ctx: ExecutionContext;

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-10-27T08:00:00Z"));
		aggregateSurfaceCache.clear();
		aggregateSurfaceInFlight.clear();
		aggregateRevalidateInFlight.clear();
		discoveryShardCache.clear();
		internalToolCache.clear();
		resolveUpstreamToolsInternally.mockReset();
		resolveUpstreamToolsInternally.mockImplementation(async () =>
			sourceApp(["read_item", "list_items"]),
		);
		colo = createColoCache();
		r2 = createR2();
		vi.stubGlobal("caches", { default: colo.cache });
		env = {
			GIT_SHA: `memory-${crypto.randomUUID()}`,
			AGGREGATE_CACHE: r2.bucket,
		} as unknown as CloudflareEnv;
		pending = [];
		ctx = {
			waitUntil: (promise: Promise<unknown>) => {
				pending.push(promise);
			},
		} as unknown as ExecutionContext;
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});
	const settleBackground = async () => {
		while (pending.length) await Promise.all(pending.splice(0));
	};

	it("drops an old surface when its replacement exceeds the entire row budget", () => {
		const surface = {
			tools: sourceApp(["read_item"]).tools,
			resources: [],
			resourceTemplates: [],
			prompts: [],
		};
		rememberAggregateSurface("small", surface, true);
		rememberAggregateSurface("growing", surface, true);
		rememberAggregateSurface(
			"growing",
			{
				...surface,
				tools: Array(MAX_AGGREGATE_SURFACE_RETAINED_ROWS + 1).fill(
					surface.tools[0],
				),
			},
			true,
		);
		expect([...aggregateSurfaceCache.keys()]).toEqual(["small"]);
		expect(aggregateSurfaceCache.retainedRows).toBe(1);
	});

	it("does not report an entry timeout after upstream resolution rejects", async () => {
		vi.useRealTimers();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const writeDataPoint = vi.fn();
		const failure = new Error("upstream resolution failed");
		resolveUpstreamToolsInternally.mockRejectedValueOnce(failure);

		await expect(
			discoverAggregateEntry(
				{ slug: "upstream" },
				{ ...env, ANALYTICS: { writeDataPoint } },
				activation.value,
				true,
				"root",
				ctx,
				[],
			),
		).rejects.toBe(failure);

		await vi.advanceTimersByTimeAsync(12_000);

		expect(writeDataPoint).not.toHaveBeenCalled();
		expect(warn).not.toHaveBeenCalled();
	});

	it("warns and skips the R2 upload when the freshness probe times out", async () => {
		vi.useRealTimers();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		r2.bucket.head.mockImplementationOnce(() => new Promise(() => {}));
		const snapshot = {
			body: () => new Response("{}").body!,
			length: 2,
			generation: "current",
			cachedAt: Date.now(),
		};
		const write = () =>
			writeAggregateR2(env, "test-key", snapshot, "root", 0, {
				ctx,
			});

		const pendingWrite = write();
		await vi.advanceTimersByTimeAsync(CACHE_TIER_BUDGET_MS);
		await pendingWrite;

		const budgetEvent = expect.objectContaining({
			event: "step_budget.exceeded",
			step: "aggregate_r2_head",
		});
		expect(r2.bucket.put).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(budgetEvent);
		expect(error).not.toHaveBeenCalledWith(budgetEvent);

		const second = write();
		await vi.advanceTimersByTimeAsync(0);
		await second;
		expect(r2.bucket.put).toHaveBeenCalledTimes(1);
	});

	it("keeps the winning cold R2 snapshot when a concurrent upload is throttled", async () => {
		vi.useRealTimers();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const snapshot = {
			body: () =>
				new Response(JSON.stringify({ value: "雪".repeat(1_500) })).body!,
			length: 1_512,
			generation: "current",
			cachedAt: Date.now(),
		};
		const put = r2.bucket.put.getMockImplementation()!;
		r2.bucket.put.mockImplementationOnce(async (key, body, options) => {
			await put(key, body, options);
			throw new Error("put: Reduce your concurrent request rate. (10058)");
		});

		const write = writeAggregateR2(env, "test-key", snapshot, "root", 1, {
			ctx,
		});
		await vi.runAllTimersAsync();
		await write;

		expect(r2.bucket.put).toHaveBeenCalledTimes(1);
		const options = r2.bucket.put.mock.calls[0]?.[2];
		expect((options?.onlyIf as Headers | undefined)?.get("If-None-Match")).toBe(
			"*",
		);
		expect(options?.customMetadata?.generation).toBe(snapshot.generation);
		expect(warn).not.toHaveBeenCalledWith(
			expect.objectContaining({ event: "aggregate.cache_write_failed" }),
		);
	});

	it("starts stale revalidation after the foreground and publishes L2 before probing R2", async () => {
		resolveUpstreamToolsInternally.mockImplementation(async (entry) =>
			entry.slug === "mount"
				? {
						...sourceApp([]),
						appId: "mount-app",
						appSlug: "mount",
						aggregateApps: [{ slug: "source" }],
					}
				: sourceApp(["read_item", "list_items"]),
		);
		const loadRoot = () =>
			aggregateAndPrefixTools(
				[{ slug: "mount", prefix: "mount" }],
				env,
				new Set(),
				ctx,
				"root",
				activation,
			);
		await loadRoot();
		await settleBackground();
		expect(colo.store.size).toBe(2);
		vi.setSystemTime(Date.now() + AGGREGATE_SURFACE_CACHE_TTL_MS + 1);
		colo.cache.match.mockClear();
		r2.bucket.put.mockClear();

		let published = false;
		const put = colo.cache.put.getMockImplementation()!;
		colo.cache.put.mockImplementation(async (request, response) => {
			await put(request, response);
			if (!request.url.includes("/revalidation-lease/")) published = true;
		});
		const head = r2.bucket.head.getMockImplementation()!;
		let publishedAtProbe: boolean | undefined;
		r2.bucket.head.mockImplementationOnce(async (key) => {
			publishedAtProbe = published;
			return head(key);
		});
		await deferAggregateRevalidation(ctx, async () => {
			const stale = await loadRoot();
			expect(stale.tools.map((tool) => tool.toolId)).toEqual([
				"mount__read_item",
				"mount__list_items",
			]);
			expect(
				colo.cache.match.mock.calls.some(([request]) =>
					request.url.includes("/revalidation-lease/"),
				),
			).toBe(false);
			return new Response();
		});
		await settleBackground();

		expect(
			colo.cache.match.mock.calls.filter(
				([request]) => !request.url.includes("/revalidation-lease/"),
			),
		).toHaveLength(1);
		expect(publishedAtProbe).toBe(true);
		expect(r2.bucket.put).not.toHaveBeenCalled();
	});

	it("serves an expired L1 copy at once until the L2 hard TTL, refreshing after the response", async () => {
		const loadRoot = () =>
			aggregateAndPrefixTools(
				[{ slug: "source", prefix: "source" }],
				env,
				new Set(),
				ctx,
				"root",
				activation,
			);
		const first = await loadRoot();
		await settleBackground();
		vi.setSystemTime(Date.now() + AGGREGATE_SURFACE_CACHE_TTL_MS + 1);
		colo.cache.match.mockClear();
		expect(await loadRoot()).toBe(first);
		expect(colo.cache.match).not.toHaveBeenCalled();
		await settleBackground();
		expect(colo.cache.match).toHaveBeenCalled();

		// Past the snapshot's hard TTL the request reads the durable tiers itself.
		vi.setSystemTime(Date.now() + 600_000);
		colo.cache.match.mockClear();
		await loadRoot();
		expect(colo.cache.match).toHaveBeenCalled();
		await settleBackground();
	});

	it("promotes the gzip R2 snapshot into L2 so the next cold isolate reads it there", async () => {
		resolveUpstreamToolsInternally.mockImplementation(async () =>
			sourceApp(Array.from({ length: 20 }, (_, index) => `tool_${index}`)),
		);
		const loadRoot = () =>
			aggregateAndPrefixTools(
				[{ slug: "source", prefix: "source" }],
				env,
				new Set(),
				ctx,
				"root",
				activation,
			);
		const built = await loadRoot();
		await settleBackground();
		expect([...r2.objects.values()][0]?.customMetadata?.encoding).toBe("gzip");

		colo.store.clear();
		aggregateSurfaceCache.clear();
		await loadRoot();
		await settleBackground();
		const [, stored] =
			[...colo.store].find(([url]) => !url.includes("/revalidation-lease/")) ??
			[];
		expect(new Headers(stored?.headers).get("x-tedix-aggregate-encoding")).toBe(
			"gzip",
		);

		aggregateSurfaceCache.clear();
		r2.bucket.get.mockClear();
		const fromL2 = await loadRoot();
		expect(r2.bucket.get).not.toHaveBeenCalled();
		expect(fromL2.tools.map((tool) => tool.toolId)).toEqual(
			built.tools.map((tool) => tool.toolId),
		);
	});

	it("loads only the requested definition after a cold gateway reads its contract snapshot", async () => {
		const mount = {
			slug: "source",
			appId: "source-app",
			hostOrganizationId: "org-test",
			prefix: "mount",
			connectionLabel: "gateway-account",
		};
		const load = (entry: AggregateAppEntry) =>
			aggregateAndPrefixTools([entry], env, new Set(), ctx, "root", activation);
		const full = await load(mount);
		await settleBackground();
		resolveUpstreamToolsInternally.mockImplementationOnce(async () => {
			const source = sourceApp(["read_item", "list_items"]);
			return {
				...source,
				tools: source.tools.map((tool) => ({
					...tool,
					inputSchema: { type: "object" },
				})),
			};
		});
		const contract = { ...mount, projection: "contract" } as const;
		await load(contract);
		await settleBackground();
		aggregateSurfaceCache.clear();
		resolveUpstreamToolsInternally.mockClear();

		const cold = await load(contract);
		expect(resolveUpstreamToolsInternally).not.toHaveBeenCalled();
		expect(cold.tools.map((tool) => tool.inputSchema)).toEqual([
			{ type: "object" },
			{ type: "object" },
		]);
		const row = cold.tools[0]!;
		expect(row.config?._discoveryShard).toBe(true);
		resolveUpstreamToolsInternally.mockResolvedValueOnce(
			sourceApp(["read_item"]),
		);
		expect(await loadGatewayToolDefinition(row, env, ctx, activation)).toEqual(
			full.tools[0],
		);
		expect(resolveUpstreamToolsInternally).toHaveBeenCalledExactlyOnceWith(
			{
				slug: "source",
				appId: "source-app",
				hostOrganizationId: "org-test",
				toolId: "read_item",
			},
			env,
			{ toolIds: ["read_item"] },
			activation.value,
			true,
			ctx,
		);
		await expect(
			loadGatewayToolDefinition(
				{ ...row, updatedAt: "older" },
				env,
				ctx,
				activation,
			),
		).rejects.toThrow("Gateway tool definition has changed");
	});

	describe("snapshot serialization", () => {
		it("streams the exact JSON that older snapshot generations hash", async () => {
			const surface = {
				tools: Array.from({ length: 300 }, (_, i) => ({
					toolId: `ns__tool_${i}`,
					title: `Werkzeug ${i} – 🚀`,
					description: "x".repeat(400),
					skipped: undefined,
				})),
				resources: [],
				resourceTemplates: [],
				prompts: [],
				degraded: undefined,
				toolScopes: { ns__tool_0: ["mcp:read"] },
			} as unknown as AggregatedMcpSurface;
			const expected = JSON.stringify(surface);
			const snapshot = serializeAggregateSnapshot(surface);
			expect(snapshot.generation).toBe(hashAggregateCacheKey(expected));
			expect(snapshot.length).toBe(expected.length);
			expect(await new Response(snapshot.body()).text()).toBe(expected);
			expect(await new Response(snapshot.body()).text()).toBe(expected);
		});
	});

	describe("discovery shards", () => {
		// Above CATALOG_SCHEMA_SEARCH_MAX_ROWS, so ranking never reads schemas.
		const manyTools = Array.from({ length: 4_001 }, (_, i) => `read_item_${i}`);
		const organizations = ["acme-unified", "globex-unified"];
		const mounts: AggregateAppEntry[] = organizations.map((slug) => ({
			slug,
			prefix: slug,
			organizationId: `org-${slug}`,
			organizationMount: true,
		}));
		let sourceToolIds: string[];
		beforeEach(() => {
			sourceToolIds = manyTools;
			resolveUpstreamToolsInternally.mockImplementation(
				async (source: AggregateAppEntry) =>
					organizations.includes(source.slug)
						? toInternalResolveResult(source.slug, {
								app: {
									id: `${source.slug}-app`,
									slug: source.slug,
									organizationId: `org-${source.slug}`,
									metadata: {
										mcpConfig: { aggregateApps: [{ slug: "source" }] },
									},
								},
								tools: [],
								catalogResources: [],
								catalogResourceTemplates: [],
							} as never)
						: sourceApp(sourceToolIds),
			);
		});
		const loadConnect = () =>
			aggregateAndPrefixTools(
				mounts,
				env,
				new Set(),
				ctx,
				"connect",
				activation,
				false,
			);

		it("rebuilds missing shards in a separate invocation after the response", async () => {
			sourceToolIds = ["read_item"];
			const rebuildWaitUntil = vi.fn();
			const rebuildCtx = { waitUntil: rebuildWaitUntil };
			const entrypoint = new DiscoveryShardRebuildEntrypoint(
				rebuildCtx as never,
				env as never,
			);
			const rebuild = vi.spyOn(entrypoint, "rebuild");
			const servingWork: Promise<unknown>[] = [];
			const hydrateInProcess = vi.fn(async () => undefined);
			const foreground = Promise.withResolvers<void>();
			refreshDiscoveryShards(
				{
					entries: mounts,
					activationEpoch: activation.value,
					rootSlug: "connect",
				},
				{
					waitUntil: (promise) => servingWork.push(promise),
					exports: { DiscoveryShardRebuildEntrypoint: entrypoint },
				},
				hydrateInProcess,
				foreground.promise,
			);
			await Promise.resolve();
			expect(rebuild).not.toHaveBeenCalled();
			foreground.resolve();
			await Promise.all(servingWork);

			// The serving request only waits on the call; shard writes belong to
			// the rebuild invocation.
			expect(servingWork).toHaveLength(1);
			expect(rebuild).toHaveBeenCalledTimes(1);
			expect(hydrateInProcess).not.toHaveBeenCalled();
			expect(rebuildWaitUntil).toHaveBeenCalled();
			expect(pending).toHaveLength(0);
			for (const mount of mounts)
				expect(
					r2.objects.has(discoveryShardR2Key(mount, activation.value)),
				).toBe(true);
			discoveryShardCache.clear();
			const shards = await loadDiscoveryShards(
				env,
				mounts,
				new Set(),
				activation.value,
			);
			expect(shards?.hydrate).toEqual([]);
			const fullCatalog = await loadConnect();
			expect(shards?.tools.map((tool) => tool.toolId).sort()).toEqual(
				fullCatalog.tools.map((tool) => tool.toolId).sort(),
			);
			expect(fullCatalog.tools.length).toBeGreaterThan(0);
			await settleBackground();
		});

		it("bounds retained shard rows and reuses a shard a request still holds", async () => {
			const rowsPerShard = Math.ceil(MAX_DISCOVERY_SHARD_L1_ROWS / 2);
			const shardMounts = ["a", "b", "c"].map((slug) => ({
				slug,
				prefix: slug,
				organizationId: `org-${slug}`,
				organizationMount: true,
			}));
			for (const mount of shardMounts)
				r2.objects.set(discoveryShardR2Key(mount, activation.value), {
					body: JSON.stringify({
						tools: Array.from({ length: rowsPerShard }, (_, i) => ({
							toolId: `${mount.slug}__tool_${i}`,
						})),
						toolScopes: {},
					}),
					customMetadata: { builtAt: String(Date.now()) },
				});
			const load = (mount: AggregateAppEntry) =>
				loadDiscoveryShards(env, [mount], new Set(), activation.value);

			const held = await load(shardMounts[0]!);
			for (const mount of shardMounts.slice(1)) await load(mount);
			const retained = [...discoveryShardCache.values()].reduce(
				(rows, shard) => rows + shard.tools.length,
				0,
			);
			expect(retained).toBeLessThanOrEqual(MAX_DISCOVERY_SHARD_L1_ROWS);
			// Evicted from the L1 but still held: the same rows, not a second parse.
			const again = await load(shardMounts[0]!);
			expect(again?.tools[0]).toBe(held?.tools[0]);
		});

		it("serves an oversized shard in full without retaining it in L1", async () => {
			const key = discoveryShardR2Key(mounts[0]!, activation.value);
			const tools = Array(MAX_DISCOVERY_SHARD_L1_ROWS + 1).fill({
				toolId: "read_item",
			});
			r2.objects.set(key, { body: JSON.stringify({ tools, toolScopes: {} }) });
			const result = await loadDiscoveryShards(
				env,
				[mounts[0]!],
				new Set(),
				activation.value,
			);
			expect(result?.tools).toHaveLength(tools.length);
			expect(discoveryShardCache.has(key)).toBe(false);
		});

		it("loads only the indexed organization named by a bounded request", async () => {
			await loadConnect();
			await settleBackground();
			discoveryShardCache.clear();
			r2.bucket.get.mockClear();
			const targeted = selectDiscoveryMounts(
				mounts,
				new Set(["acme_unified_source"]),
			);
			const shards = await loadDiscoveryShards(
				env,
				targeted,
				new Set(),
				activation.value,
			);
			expect(r2.bucket.get).toHaveBeenCalledTimes(1);
			expect(shards?.tools.length).toBeGreaterThan(0);
			expect(
				new Set(
					shards?.tools.map((tool) => tool.config?._multiOrgOrganizationId),
				),
			).toEqual(new Set(["org-acme-unified"]));
			expect(selectDiscoveryMounts(mounts, null)).toBe(mounts);
			expect(selectDiscoveryMounts(mounts, new Set(["flow"]))).toBe(mounts);
		});

		it("serves readable previous shards when one mount has none after an epoch roll", async () => {
			await loadConnect();
			await settleBackground();
			discoveryShardCache.clear();
			// globex's shards are unreadable (as when its read exceeds the budget).
			const unreadable = new Set([
				discoveryShardR2Key(mounts[1]!, "epoch-after-sync"),
				discoveryShardLastR2Key(mounts[1]!),
			]);
			r2.bucket.get.mockImplementation(async (key: string) => {
				const object = r2.objects.get(key);
				if (!object || unreadable.has(key)) return null;
				const response = new Response(object.body);
				return {
					customMetadata: object.customMetadata,
					httpMetadata: object.httpMetadata,
					body: response.body,
					json: () => response.json(),
				};
			});
			const shards = await loadDiscoveryShards(
				env,
				mounts,
				new Set(),
				"epoch-after-sync",
			);
			expect(shards?.rebuild).toEqual([mounts[0]]);
			expect(shards?.hydrate).toEqual([mounts[1]]);
			expect(shards?.mountReadCount).toBe(1);
			expect(shards?.degraded).toBe(true);
			expect(shards?.tools.length).toBeGreaterThan(0);
			expect(
				new Set(
					shards?.tools.map((tool) => tool.config?._multiOrgOrganizationId),
				),
			).toEqual(new Set(["org-acme-unified"]));
		});

		it("reads exactly one selected source schema and checks its row and organization identity", async () => {
			await loadConnect();
			await settleBackground();
			aggregateSurfaceCache.clear();
			aggregateSurfaceInFlight.clear();
			const shards = await loadDiscoveryShards(
				env,
				mounts,
				new Set(),
				activation.value,
			);
			const row = shards!.tools.find(
				(tool) => tool.toolId === "acme_unified_source__read_item_0",
			)!;
			resolveUpstreamToolsInternally.mockClear();
			const getBySlugsWithTools = vi.fn(async () => ({
				results: [
					{
						app: { id: "source-app" },
						tools: sourceApp(["read_item_0"]).tools,
					},
				],
			}));
			const client = { apps: { getBySlugsWithTools } } as unknown as Parameters<
				typeof loadDiscoveryToolDefinition
			>[2];
			const full = await loadDiscoveryToolDefinition(row, mounts, client);
			expect(getBySlugsWithTools).toHaveBeenCalledExactlyOnceWith({
				apps: [
					{
						slug: "source",
						appId: "source-app",
						hostOrganizationId: "org-acme-unified",
						toolIds: ["read_item_0"],
					},
				],
			});
			expect(resolveUpstreamToolsInternally).not.toHaveBeenCalled();
			expect(full.id).toBe(row.id);
			expect(full.toolId).toBe(row.toolId);
			expect(full.inputSchema).toHaveProperty("properties");
			expect(full.config?._discoveryShard).not.toBe(true);
			expect(row.inputSchema).toEqual({ type: "object" });
			await expect(
				loadDiscoveryToolDefinition(
					{ ...row, id: "replaced-row" },
					mounts,
					client,
				),
			).rejects.toThrow("Discovery schema is unavailable");
			getBySlugsWithTools.mockClear();
			await expect(
				loadDiscoveryToolDefinition(row, [mounts[1]!], client),
			).rejects.toThrow("no unique organization mount");
			await expect(
				loadDiscoveryToolDefinition(row, [mounts[0]!, mounts[0]!], client),
			).rejects.toThrow("no unique organization mount");
			expect(getBySlugsWithTools).not.toHaveBeenCalled();
		});
	});
});
