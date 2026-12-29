import "@tedix/db/test/register-mocked-d1-client";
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
import { extractBoundedCodeModeProgram } from "./codemode-request-extractors";
import {
	selectDefaultOrganizationMounts,
	selectDiscoveryMounts,
} from "./codemode-targeting";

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
	internalToolCache,
	loadInternalTools,
	invalidateToolDefinitionsByScope,
} from "./aggregate-internal-tool-cache";
import { toInternalResolveResult } from "./aggregate-internal-tool-hydration";
import { discoverAggregateEntry } from "./aggregate-discover";
import { loadGatewayToolDefinition } from "./aggregate-gateway-index";
import { aggregateRevalidateInFlight } from "./aggregate-revalidation";
import { deferRefreshUntilResponse } from "./foreground-response";
import { aggregateAndPrefixTools } from "./aggregate-surface";
import {
	aggregateSurfaceCache,
	AGGREGATE_L2_HARD_TTL_MS,
	AGGREGATE_SURFACE_CACHE_TTL_MS,
	MAX_AGGREGATE_SURFACE_RETAINED_ROWS,
	rememberAggregateSurface,
	releaseAggregateSchemaCaches,
} from "./aggregate-surface-cache";
import { serializeAggregateSnapshot } from "./aggregate-surface-snapshot";
import {
	clearKnownAggregateR2Snapshots,
	writeAggregateR2,
} from "./aggregate-surface-r2";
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
	readShardWithinBudget,
} from "./aggregate-discovery-shard-storage";
import { DiscoveryShardRebuildEntrypoint } from "./discovery-shard-rebuild";
import { hashAggregateCacheKey } from "./lib/cache-key-hash";
import { hydrateRequestAggregateApps } from "./mcp-request-catalog-aggregate-apps";
import { NATIVE_CATALOG_TOOLS } from "./mcp/native-catalog-tools";
import { PRE_TOOL_DEADLINE_MS, requestPhaseTimings } from "./mcp/phase-timings";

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
			etag?: string;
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
					etag: object.etag,
					customMetadata: object.customMetadata,
					httpMetadata: object.httpMetadata,
					body: response.body,
					json: () => response.json(),
					arrayBuffer: () => response.arrayBuffer(),
				};
			}),
			head: vi.fn(async (key: string) => {
				const object = objects.get(key);
				return object
					? { etag: object.etag, customMetadata: object.customMetadata }
					: null;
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
					const etag = crypto.randomUUID();
					objects.set(key, { body, etag, ...options });
					return { etag, customMetadata: options?.customMetadata };
				},
			),
		},
	};
}

function sourceApp(
	toolIds = ["read_item", "list_items"],
	inputSchema: Record<string, unknown> = {
		type: "object",
		properties: { id: { type: "string" } },
	},
) {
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
			inputSchema,
			config: { endpoint: "apps/get" },
		})),
		catalogResources: [],
		catalogResourceTemplates: [],
	} as never);
}

const activation = { value: "epoch-memory", cacheable: true };
const sourceMount = { slug: "source", prefix: "source" };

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
		aggregateRevalidateInFlight.clear();
		discoveryShardCache.clear();
		internalToolCache.clear();
		clearKnownAggregateR2Snapshots();
		resolveUpstreamToolsInternally
			.mockReset()
			.mockImplementation(async () => sourceApp());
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
	it.each([
		[5, 1000, 4],
		[70, 1, 64],
		[49, 100, 40],
	])(
		"warms all %i sources with %i rows while bounding deferred definitions",
		async (count, rows, retained) => {
			const serialized: string[] = [];
			await deferRefreshUntilResponse(ctx, async () => {
				for (let i = 0; i < count; i++) {
					const slug = "source-" + i;
					await loadInternalTools(
						slug,
						slug,
						async () =>
							({
								app: { id: slug, slug, metadata: null },
								tools: Array.from({ length: rows }, () => ({ enabled: true })),
								toJSON() {
									serialized.push(slug);
									return { slug };
								},
							}) as never,
						ctx,
					);
				}
				expect(internalToolCache.size).toBe(retained);
				await vi.waitFor(() =>
					expect(serialized).toHaveLength(count - retained),
				);
				releaseAggregateSchemaCaches();
				await vi.waitFor(() => expect(serialized).toHaveLength(count));
				return new Response();
			});
			await settleBackground();
			expect(colo.store.size).toBe(count);
			expect(new Set(serialized).size).toBe(count);
			expect(colo.cache.put).toHaveBeenCalledTimes(count);
		},
	);
	it("keeps cold definition writes behind the response and drops invalidated rows", async () => {
		const readAt = Date.now();
		const fetchSource = async () =>
			({
				app: { id: "source", slug: "source", metadata: null },
				tools: [],
			}) as never;
		await deferRefreshUntilResponse(ctx, async () => {
			await loadInternalTools("purged", "source", fetchSource, ctx);
			releaseAggregateSchemaCaches("discard");
			await loadInternalTools("old", "source", fetchSource, ctx);
			invalidateToolDefinitionsByScope();
			await loadInternalTools("current", "source", fetchSource, ctx);
			vi.setSystemTime(readAt + 5000);
			expect(colo.cache.put).not.toHaveBeenCalled();
			return new Response();
		});
		await settleBackground();
		expect(colo.cache.put).toHaveBeenCalledTimes(1);
		expect(
			colo.cache.put.mock.calls[0]?.[1].headers.get(
				"X-Tedix-Tool-Definitions-Cached-At",
			),
		).toBe(String(readAt));
	});
	const loadRoot = (entry: AggregateAppEntry = sourceMount) =>
		aggregateAndPrefixTools([entry], env, new Set(), ctx, "root", activation);
	const fakeTimeouts = () => {
		vi.useRealTimers();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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
		fakeTimeouts();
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

	it("skips the R2 upload without a warning when the freshness probe times out", async () => {
		fakeTimeouts();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const lateHead = Promise.withResolvers<null>();
		r2.bucket.head.mockReturnValueOnce(lateHead.promise);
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
		await vi.advanceTimersByTimeAsync(2_500);
		await pendingWrite;

		expect(r2.bucket.put).not.toHaveBeenCalled();
		expect(warn).not.toHaveBeenCalled();
		expect(error).not.toHaveBeenCalled();

		lateHead.resolve(null);
		await vi.advanceTimersByTimeAsync(0);
		expect(r2.bucket.put).not.toHaveBeenCalled();

		const second = write();
		await vi.advanceTimersByTimeAsync(0);
		await second;
		expect(r2.bucket.put).toHaveBeenCalledTimes(1);
	});

	it("skips the R2 head probe for a version this isolate wrote", async () => {
		fakeTimeouts();
		const snapshot = {
			body: () => new Response("{}").body!,
			length: 2,
			generation: "current",
			cachedAt: Date.now(),
		};
		const write = async (next: typeof snapshot) => {
			const pendingWrite = writeAggregateR2(env, "test-key", next, "root", 0, {
				ctx,
			});
			await vi.runAllTimersAsync();
			await pendingWrite;
		};
		await write(snapshot);
		expect(r2.bucket.head).toHaveBeenCalledTimes(1);
		const firstEtag = r2.objects.values().next().value?.etag;

		await write(snapshot);
		vi.setSystemTime(Date.now() + 1_000);
		await write({ ...snapshot, generation: "next", cachedAt: Date.now() });

		expect(r2.bucket.head).toHaveBeenCalledTimes(1);
		expect(r2.bucket.put).toHaveBeenCalledTimes(2);
		expect(r2.bucket.put.mock.calls[1]?.[2]?.onlyIf).toEqual({
			etagMatches: firstEtag,
		});
	});

	it("keeps the winning cold R2 snapshot when a concurrent upload is throttled", async () => {
		fakeTimeouts();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const snapshot = {
			body: () => new Response("{}").body!,
			length: 2,
			generation: "current",
			cachedAt: Date.now(),
		};
		r2.bucket.head.mockResolvedValueOnce(null).mockResolvedValueOnce({
			etag: "winner",
			customMetadata: {
				cachedAt: String(snapshot.cachedAt),
				generation: snapshot.generation,
			},
		});
		r2.bucket.put.mockRejectedValueOnce(
			new Error("put: Reduce your concurrent request rate. (10058)"),
		);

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
		expect(warn).not.toHaveBeenCalledWith(
			expect.objectContaining({ event: "aggregate.cache_write_failed" }),
		);
	});

	it("serves stale L1 until the hard TTL and refreshes L2 before R2 after the response", async () => {
		const mount = { slug: "mount", prefix: "mount" };
		resolveUpstreamToolsInternally.mockImplementation(async (entry) =>
			entry.slug === mount.slug
				? {
						...sourceApp([]),
						appId: "mount-app",
						appSlug: "mount",
						aggregateApps: [{ slug: "source" }],
					}
				: sourceApp(),
		);
		const first = await loadRoot(mount);
		await settleBackground();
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
		clearKnownAggregateR2Snapshots();
		const compress = vi.fn();
		vi.stubGlobal("CompressionStream", compress);
		r2.bucket.head.mockImplementationOnce(async (key) => {
			publishedAtProbe = published;
			return head(key);
		});
		await deferRefreshUntilResponse(ctx, async () => {
			expect(await loadRoot(mount)).toBe(first);
			expect(colo.cache.match).not.toHaveBeenCalled();
			return new Response();
		});
		await settleBackground();

		expect(
			colo.cache.match.mock.calls.filter(
				([request]) => !request.url.includes("/revalidation-lease/"),
			),
		).toHaveLength(2);
		// The unchanged snapshot is stored again without compressing it again.
		expect(compress).not.toHaveBeenCalled();
		expect(publishedAtProbe).toBe(true);
		expect(r2.bucket.put).not.toHaveBeenCalled();

		// Past the snapshot's hard TTL the request reads the durable tiers itself.
		vi.setSystemTime(Date.now() + AGGREGATE_L2_HARD_TTL_MS + 1);
		colo.cache.match.mockClear();
		await loadRoot(mount);
		expect(colo.cache.match).toHaveBeenCalled();
		await settleBackground();
	});

	it("writes one snapshot for a cold stored root and keeps nested snapshots for transient roots", async () => {
		const mount = { slug: "mount", prefix: "mount" };
		resolveUpstreamToolsInternally.mockImplementation(async (entry) =>
			entry.slug === mount.slug
				? {
						...sourceApp([]),
						appId: "mount-app",
						appSlug: "mount",
						aggregateApps: [{ slug: "source" }],
					}
				: sourceApp(),
		);
		const snapshotWrites = () =>
			colo.cache.put.mock.calls.filter(
				([request]) => !request.url.includes("/revalidation-lease/"),
			).length;

		// The root snapshot covers its nested graph; serializing and writing each
		// nested graph as well doubled the work of a cold tedix-unified build.
		const stored = await loadRoot(mount);
		await settleBackground();
		expect(stored.tools.map((tool) => tool.toolId)).toEqual([
			"mount__read_item",
			"mount__list_items",
		]);
		expect(colo.cache.match).toHaveBeenCalledTimes(1);
		expect(snapshotWrites()).toBe(1);
		expect(r2.bucket.put).toHaveBeenCalledTimes(1);

		// A transient root stores nothing itself, so its nested graph keeps one.
		colo.cache.put.mockClear();
		await aggregateAndPrefixTools(
			[{ ...mount, prefix: "other" }],
			env,
			new Set(),
			ctx,
			"other",
			activation,
			false,
		);
		await settleBackground();
		expect(snapshotWrites()).toBe(1);
	});

	it("answers a cold rebuild before it hashes or stores the snapshot", async () => {
		const builtAt = Date.now();
		await deferRefreshUntilResponse(ctx, async () => {
			await loadRoot();
			vi.setSystemTime(builtAt + 5_000);
			await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
			expect([...aggregateSurfaceCache.values()]).toEqual([
				expect.not.objectContaining({ generation: expect.anything() }),
			]);
			expect(r2.bucket.put).not.toHaveBeenCalled();
			return new Response();
		});
		await settleBackground();
		const stored = r2.bucket.put.mock.calls[0]?.[2]?.customMetadata;
		expect(stored?.cachedAt).toBe(String(builtAt));
		// The isolate's copy learns its generation, so later reads can reuse it.
		expect([...aggregateSurfaceCache.values()][0]?.generation).toBe(
			stored?.generation,
		);
	});

	const hydrateGateway = async (
		requestedToolName: string,
		aggregateNamespaces: Set<string> | null,
	) => {
		const result = await hydrateRequestAggregateApps({
			cachedData: {
				tools: [...NATIVE_CATALOG_TOOLS],
				metadata: {
					mcpConfig: { codeMode: true, aggregateApps: [sourceMount] },
				},
			},
			resolvedApp: { app: { slug: "gateway", organizationId: "org-test" } },
			env,
			ctx,
			multiOrgResource: false,
			requestedToolName,
			connectTaskRequest: false,
			readBody: async () => null,
			requestedCodeModeNamespaces: null,
			aggregateNamespaces,
			directHomeKernelCall: false,
		} as unknown as Parameters<typeof hydrateRequestAggregateApps>[0]);
		if (result instanceof Response) throw new Error("no catalog");
		const row = result.cachedData.tools.find(
			(tool) => tool.toolId === "source__read_item",
		)!;
		return { row, load: () => result.loadGatewayTool!(row as never) };
	};

	it.each([
		["search_native_tools", null, true],
		["search_native_tools", new Set(["source"]), false],
		["source__read_item", new Set(["source"]), true],
		// Runs other loaded tools, which need their full definitions.
		["home__read_work_boundary", new Set(["home", "source"]), false],
	])(
		"reads compact rows only for calls that load definitions one by one (%s, %s)",
		async (toolName, aggregateNamespaces, compact) => {
			const { row, load } = await hydrateGateway(toolName, aggregateNamespaces);
			expect(row.config?._discoveryShard === true).toBe(compact);
			if (compact)
				expect((await load()).inputSchema).toHaveProperty("properties.id");
		},
	);

	it("still runs a direct call when its definition changed after the compact row", async () => {
		const { load } = await hydrateGateway(
			"source__read_item",
			new Set(["source"]),
		);
		// The single-definition read fails; the full catalog still has the tool.
		resolveUpstreamToolsInternally.mockResolvedValueOnce(sourceApp([]));
		const tool = await load();
		expect(tool.toolId).toBe("source__read_item");
		expect(tool.inputSchema).toHaveProperty("properties.id");
		expect(tool.config?._discoveryShard).toBeUndefined();
	});

	it("promotes the gzip R2 snapshot into L2 so the next cold isolate reads it there", async () => {
		resolveUpstreamToolsInternally.mockImplementation(async () =>
			sourceApp(Array.from({ length: 20 }, (_, index) => `tool_${index}`)),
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

	it("falls back to R2 before the pre-tool deadline while an L2 body is still trickling in", async () => {
		await loadRoot();
		await settleBackground();
		aggregateSurfaceCache.clear();
		const now = Date.now();
		vi.useRealTimers();
		vi.useFakeTimers({
			toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
		});
		vi.setSystemTime(now);
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const match = colo.cache.match.getMockImplementation()!;
		colo.cache.match.mockImplementation(async (request: Request) => {
			const stored = colo.store.get(request.url);
			if (!stored || request.url.includes("/revalidation-lease/"))
				return match(request);
			// 20 Dec 2026: the match was slow and the body kept arriving for 5 s.
			await new Promise((resolve) => setTimeout(resolve, 1_000));
			const bytes = new Uint8Array(stored.body);
			let offset = 0;
			const body = new ReadableStream<Uint8Array>({
				async pull(controller) {
					await new Promise((resolve) => setTimeout(resolve, 400));
					if (offset >= bytes.length) return controller.close();
					controller.enqueue(bytes.slice(offset, offset + 16));
					offset += 16;
				},
			});
			return new Response(body, { headers: stored.headers });
		});
		// A new request: its timings start under the fake clock.
		ctx = { waitUntil: ctx.waitUntil } as ExecutionContext;
		requestPhaseTimings(ctx).armPreToolDeadline(PRE_TOOL_DEADLINE_MS);
		r2.bucket.get.mockClear();

		const load = loadRoot();
		await vi.advanceTimersByTimeAsync(PRE_TOOL_DEADLINE_MS - 500);
		expect(r2.bucket.get).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(500);
		expect((await load).tools.length).toBeGreaterThan(0);
		await vi.runAllTimersAsync();
		await settleBackground();
	});

	it("goes straight to R2 without an error line when the pre-tool deadline leaves no time for L2", async () => {
		await loadRoot();
		await settleBackground();
		aggregateSurfaceCache.clear();
		const now = Date.now();
		vi.useRealTimers();
		vi.useFakeTimers({
			toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
		});
		vi.setSystemTime(now);
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		ctx = { waitUntil: ctx.waitUntil } as ExecutionContext;
		requestPhaseTimings(ctx).armPreToolDeadline(PRE_TOOL_DEADLINE_MS);
		// 21 Dec 2026: earlier work had used all but the R2 reserve.
		vi.advanceTimersByTime(PRE_TOOL_DEADLINE_MS - 1_000);
		colo.cache.match.mockClear();
		r2.bucket.get.mockClear();

		const load = loadRoot();
		await vi.advanceTimersByTimeAsync(100);
		expect((await load).tools.length).toBeGreaterThan(0);
		expect(
			colo.cache.match.mock.calls.filter(
				([request]) => !request.url.includes("/revalidation-lease/"),
			),
		).toHaveLength(0);
		expect(r2.bucket.get).toHaveBeenCalledTimes(1);
		expect(error).not.toHaveBeenCalled();
		await vi.runAllTimersAsync();
		await settleBackground();
	});

	it("loads only the requested definition after a cold gateway reads its contract snapshot", async () => {
		const mount = {
			slug: "source",
			appId: "source-app",
			hostOrganizationId: "org-test",
			prefix: "mount",
		};
		const full = await loadRoot(mount);
		await settleBackground();
		resolveUpstreamToolsInternally.mockResolvedValueOnce(
			sourceApp(undefined, { type: "object" }),
		);
		const contract = { ...mount, projection: "contract" } as const;
		await loadRoot(contract);
		await settleBackground();
		aggregateSurfaceCache.clear();
		resolveUpstreamToolsInternally.mockClear();

		const cold = await loadRoot(contract);
		expect(resolveUpstreamToolsInternally).not.toHaveBeenCalled();
		const row = cold.tools[0]!;
		expect(row.inputSchema).toEqual({ type: "object" });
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
		// The two cache tiers each need an independent stream.
		for (const body of [snapshot.body(), snapshot.body()])
			expect(await new Response(body).text()).toBe(expected);
	});

	describe("discovery shards", () => {
		const mounts: AggregateAppEntry[] = ["acme-unified", "globex-unified"].map(
			(slug) => ({
				slug,
				prefix: slug,
				organizationId: `org-${slug}`,
				organizationMount: true,
			}),
		);
		const [acme, globex] = [mounts[0]!, mounts[1]!];
		const loadShards = (entries = mounts, epoch = activation.value) =>
			loadDiscoveryShards(env, entries, new Set(), epoch);
		const storeShard = (key: string, toolIds: string[]) => {
			r2.objects.set(key, {
				body: JSON.stringify({
					tools: toolIds.map((toolId) => ({ toolId })),
					toolScopes: {},
				}),
				customMetadata: { builtAt: String(Date.now()) },
			});
		};
		const mockMountedSources = () => {
			resolveUpstreamToolsInternally.mockImplementation(
				async (source: AggregateAppEntry) =>
					mounts.some((mount) => mount.slug === source.slug)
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
						: sourceApp(source.slug === "source" ? undefined : []),
			);
		};
		const buildConnectShards = async () => {
			mockMountedSources();
			await aggregateAndPrefixTools(
				mounts,
				env,
				new Set(),
				ctx,
				"connect",
				activation,
				false,
			);
			await settleBackground();
		};

		it("rebuilds missing shards in a separate invocation after the response", async () => {
			mockMountedSources();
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
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			expect(rebuild).not.toHaveBeenCalled();
			// A cold caller on the same isolate must wait for the reserved mount.
			const joined = refreshDiscoveryShards(
				{
					entries: [acme],
					activationEpoch: activation.value,
					rootSlug: "connect",
				},
				ctx,
				hydrateInProcess,
			);
			foreground.resolve();
			await joined;
			expect(r2.objects.has(discoveryShardLastR2Key(acme))).toBe(true);
			await Promise.all(servingWork);

			// The serving request only waits on the call; shard writes belong to
			// the rebuild invocation.
			expect(rebuild).toHaveBeenCalledTimes(1);
			expect(hydrateInProcess).not.toHaveBeenCalled();
			expect(rebuildWaitUntil).toHaveBeenCalled();
			discoveryShardCache.clear();
			const shards = await loadShards();
			expect(shards?.tools.map((tool) => tool.toolId).sort()).toEqual([
				"acme_unified_source__list_items",
				"acme_unified_source__read_item",
				"globex_unified_source__list_items",
				"globex_unified_source__read_item",
			]);
		});

		it("bounds retained shard rows and reuses a shard a request still holds", async () => {
			const epoch = "epoch-row-budget";
			const key = discoveryShardR2Key(acme, epoch);
			const rowsPerShard = Math.ceil(MAX_DISCOVERY_SHARD_L1_ROWS / 2);
			const shardMounts = [
				...mounts,
				{
					...globex,
					slug: "third",
					prefix: "third",
					organizationId: "org-third",
				},
			];
			for (const mount of shardMounts)
				storeShard(
					discoveryShardR2Key(mount, epoch),
					Array.from(
						{ length: rowsPerShard },
						(_, i) => `${mount.slug}__tool_${i}`,
					),
				);

			await loadShards([acme], epoch);
			const held = discoveryShardCache.get(key)!;
			for (const mount of shardMounts.slice(1))
				await loadShards([mount], epoch);
			const retained = [...discoveryShardCache.values()].reduce(
				(rows, shard) => rows + shard.tools.length,
				0,
			);
			expect(retained).toBeLessThanOrEqual(MAX_DISCOVERY_SHARD_L1_ROWS);
			// Evicted from the L1 but still held: the same rows, not a second parse.
			expect(discoveryShardCache.has(key)).toBe(false);
			expect((await loadShards([acme], epoch))?.tools[0]).toBe(held.tools[0]);
		});

		it("serves an oversized shard in full without retaining it in L1", async () => {
			const key = discoveryShardR2Key(acme, activation.value);
			const rowCount = MAX_DISCOVERY_SHARD_L1_ROWS + 1;
			storeShard(key, Array<string>(rowCount).fill("read_item"));
			expect((await loadShards([acme]))?.tools).toHaveLength(rowCount);
			expect(discoveryShardCache.has(key)).toBe(false);
		});

		it("loads only the indexed organization named by a bounded request", async () => {
			for (const mount of mounts)
				storeShard(discoveryShardR2Key(mount, activation.value), [mount.slug]);
			const targeted = selectDiscoveryMounts(
				mounts,
				new Set(["acme_unified_source"]),
			);
			const shards = await loadShards(targeted);
			expect(r2.bucket.get).toHaveBeenCalledTimes(1);
			expect(shards?.tools.map((tool) => tool.toolId)).toEqual([acme.slug]);
		});

		it("loads other organizations only for programs that can reach them", async () => {
			const load = async (code: string) => {
				const program = await extractBoundedCodeModeProgram({
					method: "tools/call",
					params: { name: "code", arguments: { code } },
				});
				return selectDefaultOrganizationMounts(
					mounts,
					program,
					globex.organizationId,
				)?.map((mount) => mount.slug);
			};
			const own = [globex.slug];
			const all = [acme.slug, globex.slug];
			for (const [code, expected] of [
				["async () => await work.list_work_items({ limit: 5 })", own],
				["async () => tedix.list_apps({})", own],
				[
					"async () => { const r = await work.get({}); return r.items.map((x) => x.id); }",
					own,
				],
				[
					"async () => [await work.list({}), await acme_unified_crm.list({})]",
					all,
				],
				// A name the scan loses in a ternary still keeps its organization.
				[
					"async () => { const api = flag ? acme_unified_crm : work; return work.list({}); }",
					undefined,
				],
				[
					"async (big) => { const api = big ? acme_unified_crm : work; return work.list({}); }",
					all,
				],
				["async () => notion.search({})", undefined],
				["async () => [work.list({}), platform.list_orgs({})]", undefined],
				["async () => discover.search({ query: 'work' })", undefined],
				["async () => globalThis['wo' + 'rk'].list({})", undefined],
				["async (name) => work[name]({})", undefined],
			] as const)
				expect([code, await load(code)]).toEqual([code, expected]);
		});

		it("serves no shard without an error log when the R2 read stalls", async () => {
			fakeTimeouts();
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			r2.bucket.get.mockReturnValueOnce(new Promise(() => {}));

			const read = readShardWithinBudget(
				env,
				discoveryShardR2Key(acme, "epoch-stalled"),
			);
			await vi.advanceTimersByTimeAsync(2_500);

			await expect(read).resolves.toBeNull();
			expect(error).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledTimes(1);
		});

		it("answers cold Code Mode discovery with the first rebuilt shard", async () => {
			mockMountedSources();
			await deferRefreshUntilResponse(ctx, async () => {
				const result = await hydrateRequestAggregateApps({
					cachedData: {
						tools: [],
						metadata: { mcpConfig: { codeMode: true } },
					},
					resolvedApp: { app: { slug: "connect" } },
					env,
					ctx,
					multiOrgResource: true,
					multiOrgSelection: {
						organizations: mounts.map(({ slug, organizationId }) => ({
							gatewaySlug: slug,
							organizationId,
						})),
					},
					requestedToolName: "code",
					readBody: async () => ({
						params: {
							arguments: { code: 'async () => discover.search("items")' },
						},
					}),
					requestedCodeModeNamespaces: null,
					aggregateNamespaces: null,
				} as unknown as Parameters<typeof hydrateRequestAggregateApps>[0]);
				if (result instanceof Response)
					throw new Error(`Discovery returned ${result.status}`);
				expect(result.cachedData.tools.map((tool) => tool.toolId)).toContain(
					"acme_unified_source__list_items",
				);
				expect(result.codeModeCatalogComplete).toBe(false);
				expect(r2.objects.has(discoveryShardLastR2Key(globex))).toBe(false);
				return new Response();
			});
			await settleBackground();
			expect(r2.objects.has(discoveryShardLastR2Key(globex))).toBe(true);
		});

		it("serves readable previous shards when one mount has none after an epoch roll", async () => {
			for (const mount of mounts)
				storeShard(discoveryShardR2Key(mount, activation.value), [mount.slug]);
			expect((await loadShards())?.tools).toHaveLength(2);
			// Written before the deploy: deriving this with today's key would hide key drift.
			storeShard("aggregate-discovery-last/v1/092b1eda745904", [
				"previous-acme",
			]);
			expect(
				(await loadShards([{ ...acme, readOnly: true }], "epoch-after-sync"))
					?.tools,
			).toEqual([]);

			const shards = await loadShards(mounts, "epoch-after-sync");
			expect(shards?.rebuild).toEqual([acme]);
			expect(shards?.hydrate).toEqual([globex]);
			expect(shards?.degraded).toBe(true);
			expect(shards?.tools.map((tool) => tool.toolId)).toEqual([
				"previous-acme",
			]);
		});

		it("skips the missed read of later mounts after an epoch roll", async () => {
			const many = Array.from({ length: 6 }, (_, i) => ({
				...acme,
				slug: `org-${i}`,
				prefix: `org-${i}`,
				organizationId: `org-${i}`,
			}));
			for (const mount of many)
				storeShard(discoveryShardLastR2Key(mount), [mount.slug]);
			const rebuilt = many[4]!;
			storeShard(discoveryShardR2Key(rebuilt, "epoch-rolled"), ["rebuilt"]);

			const shards = await loadShards(many, "epoch-rolled");
			expect(shards?.tools.map((tool) => tool.toolId)).toEqual([
				"org-0",
				"org-1",
				"org-2",
				"org-3",
				"rebuilt",
				"org-5",
			]);
			const currentReads = r2.bucket.get.mock.calls.filter(([key]) =>
				many.some(
					(mount) => key === discoveryShardR2Key(mount, "epoch-rolled"),
				),
			);
			// The first two mounts, then only the one the probe found.
			expect(currentReads).toHaveLength(3);
		});

		it("reads exactly one selected source schema and checks its row and organization identity", async () => {
			await buildConnectShards();
			const shards = await loadShards([acme]);
			const row = shards!.tools.find(
				(tool) => tool.toolId === "acme_unified_source__read_item",
			)!;
			const getBySlugsWithTools = vi.fn(async () => ({
				results: [
					{
						app: { id: "source-app" },
						tools: sourceApp(["read_item"]).tools,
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
						toolIds: ["read_item"],
					},
				],
			});
			expect(full.toolId).toBe(row.toolId);
			expect(full.inputSchema).toHaveProperty("properties.id");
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
				loadDiscoveryToolDefinition(row, [globex], client),
			).rejects.toThrow("no unique organization mount");
			await expect(
				loadDiscoveryToolDefinition(row, [acme, acme], client),
			).rejects.toThrow("no unique organization mount");
			expect(getBySlugsWithTools).not.toHaveBeenCalled();
		});
	});
});
