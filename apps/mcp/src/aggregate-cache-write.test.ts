/**
 * A snapshot write slower than its cache-tier budget must stop blocking the
 * request but still finish: before this, the budget released the await and the
 * Worker dropped the unfinished put, so the catalog was never cached and every
 * isolate rebuilt it from D1 at the same time.
 */
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
	AGGREGATE_R2_REFRESH_MS,
	readAggregateR2,
	serializeAggregateSnapshot,
	writeAggregateR2,
} from "./aggregate-surface-cache";
import type { AggregatedMcpSurface } from "./aggregate-types";
import { CACHE_TIER_BUDGET_MS } from "./lib/step-budget";

afterEach(() => vi.useRealTimers());

it("keeps a slow R2 snapshot write alive past the request budget", async () => {
	vi.useFakeTimers();
	let finish!: () => void;
	const put = vi.fn(
		() =>
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
	);
	const kept: Promise<unknown>[] = [];
	const ctx = { waitUntil: (promise: Promise<unknown>) => kept.push(promise) };
	const env = { AGGREGATE_CACHE: { put } } as unknown as CloudflareEnv;

	const write = writeAggregateR2(
		env,
		"example-key",
		{ body: "{}", cachedAt: 1, generation: "g1" },
		"example-app",
		0,
		ctx,
	);
	await vi.advanceTimersByTimeAsync(CACHE_TIER_BUDGET_MS + 1);
	await write;

	expect(put).toHaveBeenCalledOnce();
	expect(kept).toHaveLength(1);
	let settled = false;
	void kept[0]!.then(() => {
		settled = true;
	});
	await Promise.resolve();
	expect(settled).toBe(false);
	finish();
	await kept[0];
	expect(settled).toBe(true);
});

it("gzip-compresses large R2 snapshots and decompresses on read", async () => {
	const stored = new Map<
		string,
		{
			body: string | ArrayBuffer;
			httpMetadata?: Record<string, string>;
			customMetadata?: Record<string, string>;
		}
	>();
	const env = {
		AGGREGATE_CACHE: {
			put: vi.fn(
				async (
					key: string,
					body: string | ArrayBuffer,
					options?: {
						httpMetadata?: Record<string, string>;
						customMetadata?: Record<string, string>;
					},
				) => {
					stored.set(key, {
						body,
						httpMetadata: options?.httpMetadata,
						customMetadata: options?.customMetadata,
					});
				},
			),
			get: vi.fn(async (key: string) => {
				const entry = stored.get(key);
				if (!entry) return null;
				const response = new Response(entry.body);
				return {
					httpMetadata: entry.httpMetadata,
					customMetadata: entry.customMetadata,
					body: response.body,
					json: () => response.json(),
				};
			}),
		},
	} as unknown as CloudflareEnv;

	const surface: AggregatedMcpSurface = {
		tools: Array.from({ length: 40 }, (_, i) => ({
			id: `tool-${i}`,
			toolId: `tedix__list_items_${i}`,
			title: `List Items ${i}`,
			description: "List workspace items with pagination and filtering.",
			toolTypeId: "rpc",
			enabled: true,
			inputSchema: {
				type: "object",
				properties: { limit: { type: "number" }, cursor: { type: "string" } },
			},
			config: { endpoint: `items/list_${i}` },
		})) as unknown as AggregatedMcpSurface["tools"],
		resources: [],
		resourceTemplates: [],
		prompts: [],
		degraded: false,
		toolScopes: {},
	};
	const snapshot = serializeAggregateSnapshot(surface);
	await writeAggregateR2(env, "large-key", snapshot, "tedix", 40);

	const [entry] = [...stored.values()];
	expect(entry?.customMetadata?.encoding).toBe("gzip");
	expect(entry?.httpMetadata?.contentEncoding).toBe("gzip");
	expect(entry?.body).toBeInstanceOf(ArrayBuffer);
	expect((entry?.body as ArrayBuffer).byteLength).toBeLessThan(
		snapshot.body.length / 2,
	);

	const loaded = await readAggregateR2(env, "large-key");
	expect(loaded?.surface).toEqual(surface);
	expect(loaded?.generation).toBe(snapshot.generation);
});

it("skips redundant R2 upload when skipIfFresh matches generation within refresh window", async () => {
	const now = Date.now();
	const head = vi.fn(async () => ({
		customMetadata: {
			generation: "gen-same",
			cachedAt: String(now - 60_000),
		},
	}));
	const put = vi.fn(async () => undefined);
	const env = { AGGREGATE_CACHE: { head, put } } as unknown as CloudflareEnv;

	await writeAggregateR2(
		env,
		"reval-key",
		{ body: "{}", cachedAt: now, generation: "gen-same" },
		"tedix",
		10,
		undefined,
		{ skipIfFresh: true },
	);
	expect(head).toHaveBeenCalledOnce();
	expect(put).not.toHaveBeenCalled();

	// Past the refresh window, an unchanged generation still refreshes R2.
	head.mockResolvedValueOnce({
		customMetadata: {
			generation: "gen-same",
			cachedAt: String(now - AGGREGATE_R2_REFRESH_MS - 1_000),
		},
	});
	await writeAggregateR2(
		env,
		"reval-key",
		{ body: "{}", cachedAt: now, generation: "gen-same" },
		"tedix",
		10,
		undefined,
		{ skipIfFresh: true },
	);
	expect(put).toHaveBeenCalledOnce();
});
