import { expect, it, vi } from "vite-plus/test";
import {
	AGGREGATE_R2_REFRESH_MS,
	readAggregateR2,
	serializeAggregateSnapshot,
	writeAggregateR2,
} from "./aggregate-surface-cache";
import type { AggregatedMcpSurface } from "./aggregate-types";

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
		{ skipIfFresh: true },
	);
	expect(put).toHaveBeenCalledOnce();
});
