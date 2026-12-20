import { afterEach, expect, it, vi } from "vite-plus/test";
import { resolveAppFromHostname } from "./resolution";
import { purgeAppResolutionCacheKeys } from "./resolution-cache";
import {
	PRE_TOOL_DEADLINE_MS,
	PRE_TOOL_LIVE_GRANT_DEADLINE_MS,
	requestPhaseTimings,
} from "./mcp/phase-timings";

const { getByDomain, getBySlugWithTools } = vi.hoisted(() => ({
	getByDomain: vi.fn(),
	getBySlugWithTools: vi.fn(),
}));
vi.mock("./lib/api-client", () => ({
	getApiClient: () => ({ apps: { getByDomain, getBySlugWithTools } }),
}));

afterEach(() => {
	vi.useRealTimers();
	vi.resetAllMocks();
});

function backgroundTasks() {
	const pending: Promise<unknown>[] = [];
	return {
		waitUntil(task: Promise<unknown>) {
			pending.push(task);
		},
		async drain() {
			while (pending.length) await Promise.all(pending.splice(0));
		},
	};
}

function memoryBucket() {
	const objects = new Map<string, string>();
	const metadata = new Map<string, Record<string, string>>();
	const head = (key: string) => {
		const etag = objects.get(key);
		return etag === undefined
			? null
			: { etag, customMetadata: metadata.get(key) };
	};
	const bucket = {
		head: vi.fn(async (key: string) => head(key)),
		get: vi.fn(async (key: string) => {
			const body = objects.get(key);
			if (body === undefined) return null;
			const customMetadata = metadata.get(key);
			return customMetadata
				? {
						customMetadata,
						body: new ReadableStream(),
						json: async () => JSON.parse(body),
					}
				: { json: async () => JSON.parse(body) };
		}),
		put: vi.fn(async (key: string, value: string, options?: R2PutOptions) => {
			const existing = head(key);
			const condition = options?.onlyIf;
			if (condition instanceof Headers) {
				if (condition.get("If-None-Match") === "*" && existing) return null;
			} else if (
				condition?.etagMatches !== undefined &&
				condition.etagMatches !== existing?.etag
			) {
				return null;
			}
			objects.set(key, value);
			metadata.set(key, options?.customMetadata ?? {});
			return head(key);
		}),
		delete: async (keys: string[]) => {
			for (const key of keys) {
				objects.delete(key);
				metadata.delete(key);
			}
		},
	};
	return { bucket, objects };
}

it("serves a stale app during refresh and renews unchanged snapshots before they expire", async () => {
	vi.useFakeTimers();
	const host = { type: "subdomain", appSlug: "swr" } as const;
	const { bucket } = memoryBucket();
	const env = { AGGREGATE_CACHE: bucket } as unknown as CloudflareEnv;
	const ctx = backgroundTasks();
	const resolve = () => resolveAppFromHostname(host, env, ctx);

	getBySlugWithTools.mockResolvedValueOnce({ app: { id: "v1" } });
	const cold = resolve();
	await vi.advanceTimersByTimeAsync(0);
	await expect(cold).resolves.toMatchObject({ app: { id: "v1" } });
	await ctx.drain();
	await expect(resolve()).resolves.toMatchObject({ app: { id: "v1" } });
	expect(getBySlugWithTools).toHaveBeenCalledOnce();

	const refresh = Promise.withResolvers<{ app: { id: string } }>();
	getBySlugWithTools.mockReturnValueOnce(refresh.promise);
	await vi.advanceTimersByTimeAsync(61_000);
	const during = await Promise.all([resolve(), resolve()]);
	expect(during).toMatchObject([{ app: { id: "v1" } }, { app: { id: "v1" } }]);
	// The refresh waits until the request's own checks have had apps/api.
	expect(getBySlugWithTools).toHaveBeenCalledOnce();
	await vi.advanceTimersByTimeAsync(4_000);
	expect(getBySlugWithTools).toHaveBeenCalledTimes(2);
	refresh.resolve({ app: { id: "v2" } });
	await ctx.drain();
	await expect(resolve()).resolves.toMatchObject({ app: { id: "v2" } });
	expect(getBySlugWithTools).toHaveBeenCalledTimes(2);
	expect(bucket.put).toHaveBeenCalledTimes(2);

	getBySlugWithTools.mockResolvedValueOnce({ app: { id: "v2" } });
	await vi.advanceTimersByTimeAsync(61_000);
	await resolve();
	await vi.advanceTimersByTimeAsync(4_000);
	await ctx.drain();
	expect(getBySlugWithTools).toHaveBeenCalledTimes(3);
	expect(bucket.put).toHaveBeenCalledTimes(2);

	getBySlugWithTools.mockResolvedValueOnce({ app: { id: "v2" } });
	await vi.advanceTimersByTimeAsync(239_000);
	await resolve();
	await vi.advanceTimersByTimeAsync(4_000);
	await ctx.drain();
	expect(bucket.put).toHaveBeenCalledTimes(3);
	expect(JSON.parse(bucket.put.mock.lastCall![1]).cachedAt).toBe(Date.now());
});

it("backs off after a transient refresh failure without postponing a purge", async () => {
	vi.useFakeTimers();
	const host = { type: "subdomain", appSlug: "refresh-backoff" } as const;
	const { bucket } = memoryBucket();
	const env = { AGGREGATE_CACHE: bucket } as unknown as CloudflareEnv;
	const ctx = backgroundTasks();
	const resolve = () => resolveAppFromHostname(host, env, ctx);
	getBySlugWithTools
		.mockResolvedValueOnce({ app: { id: "cached" } })
		.mockRejectedValueOnce({ code: "SERVICE_UNAVAILABLE" })
		.mockResolvedValueOnce({ app: { id: "after-purge" } });

	const cold = resolve();
	await vi.advanceTimersByTimeAsync(0);
	await expect(cold).resolves.toMatchObject({ app: { id: "cached" } });
	await ctx.drain();
	await vi.advanceTimersByTimeAsync(61_000);
	await expect(resolve()).resolves.toMatchObject({ app: { id: "cached" } });
	await vi.advanceTimersByTimeAsync(PRE_TOOL_DEADLINE_MS);
	await ctx.drain();
	expect(getBySlugWithTools).toHaveBeenCalledTimes(2);

	await expect(resolve()).resolves.toMatchObject({ app: { id: "cached" } });
	await vi.advanceTimersByTimeAsync(PRE_TOOL_DEADLINE_MS);
	expect(getBySlugWithTools).toHaveBeenCalledTimes(2);
	await ctx.drain();

	await purgeAppResolutionCacheKeys(env, ["mcp-subdomain:refresh-backoff"]);
	const afterPurge = resolve();
	await vi.advanceTimersByTimeAsync(0);
	await expect(afterPurge).resolves.toMatchObject({
		app: { id: "after-purge" },
	});
	await ctx.drain();
	expect(getBySlugWithTools).toHaveBeenCalledTimes(3);
});

it("serves a stale snapshot to a cold isolate and stops using it once a purge rolls the epoch", async () => {
	vi.useFakeTimers();
	const host = { type: "subdomain", appSlug: "cold-snapshot" } as const;
	const { bucket, objects } = memoryBucket();
	objects.set(
		"app-resolution/v1/mcp-subdomain%3Acold-snapshot",
		JSON.stringify({
			cachedAt: Date.now() - 300_000,
			app: { app: { id: "snapshot" } },
			epoch: null,
		}),
	);
	const env = { AGGREGATE_CACHE: bucket } as unknown as CloudflareEnv;
	const ctx = backgroundTasks();
	const resolve = () => resolveAppFromHostname(host, env, ctx);
	getBySlugWithTools.mockResolvedValue({ app: { id: "live" } });

	const timings = requestPhaseTimings(ctx);
	timings.armPreToolDeadline(PRE_TOOL_DEADLINE_MS);
	const cold = resolve();
	await vi.advanceTimersByTimeAsync(0);
	await expect(cold).resolves.toMatchObject({ app: { id: "snapshot" } });
	await vi.advanceTimersByTimeAsync(1_718);
	timings.extendDeadline(PRE_TOOL_LIVE_GRANT_DEADLINE_MS);
	expect(timings.preToolBudgetMs(250)).toBeGreaterThan(7_642);
	await vi.advanceTimersByTimeAsync(7_642);
	expect(getBySlugWithTools).not.toHaveBeenCalled();
	await vi.advanceTimersToNextTimerAsync();
	await ctx.drain();
	expect(getBySlugWithTools).toHaveBeenCalledOnce();
	await expect(resolve()).resolves.toMatchObject({ app: { id: "live" } });

	await purgeAppResolutionCacheKeys(env, ["mcp-subdomain:cold-snapshot"]);
	getBySlugWithTools.mockResolvedValue({ app: { id: "after-purge" } });
	const next = resolve();
	await vi.advanceTimersByTimeAsync(0);
	await expect(next).resolves.toMatchObject({ app: { id: "after-purge" } });
});

it("serves the snapshot to a cold isolate whose epoch read takes seconds", async () => {
	vi.useFakeTimers();
	const host = { type: "subdomain", appSlug: "slow-epoch" } as const;
	const { bucket, objects } = memoryBucket();
	objects.set(
		"app-resolution/v1/mcp-subdomain%3Aslow-epoch",
		JSON.stringify({
			cachedAt: Date.now(),
			app: { app: { id: "snapshot" } },
			epoch: null,
		}),
	);
	const head = bucket.head.getMockImplementation()!;
	bucket.head.mockImplementation(async (key) => {
		if (key.startsWith("app-resolution-epoch/"))
			await new Promise((resolve) => setTimeout(resolve, 5_000));
		return head(key);
	});
	const env = { AGGREGATE_CACHE: bucket } as unknown as CloudflareEnv;
	const cold = resolveAppFromHostname(host, env, backgroundTasks());
	await vi.advanceTimersByTimeAsync(5_000);
	await expect(cold).resolves.toMatchObject({ app: { id: "snapshot" } });
	expect(getBySlugWithTools).not.toHaveBeenCalled();
});

it("resolves live during an epoch outage, reports it once, and resumes cache reads on recovery", async () => {
	vi.useFakeTimers();
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const host = { type: "subdomain", appSlug: "epoch-outage" } as const;
		const { bucket, objects } = memoryBucket();
		objects.set(
			"app-resolution/v1/mcp-subdomain%3Aepoch-outage",
			JSON.stringify({
				cachedAt: Date.now(),
				app: { app: { id: "snapshot" } },
				epoch: "current",
			}),
		);
		await bucket.put(
			"app-resolution-epoch/v1/mcp-subdomain%3Aepoch-outage",
			JSON.stringify({ epoch: "current" }),
			{ customMetadata: { epoch: "current" } },
		);
		bucket.head
			.mockRejectedValueOnce(new Error("internal error (10001)"))
			.mockRejectedValueOnce(new Error("internal error (10001)"));
		getBySlugWithTools.mockResolvedValue({ app: { id: "live" } });
		const env = { AGGREGATE_CACHE: bucket } as unknown as CloudflareEnv;
		const ctx = backgroundTasks();
		const resolve = () => resolveAppFromHostname(host, env, ctx);

		for (const elapsed of [0, 0, 2_500]) {
			await vi.advanceTimersByTimeAsync(elapsed);
			await expect(resolve()).resolves.toMatchObject({ app: { id: "live" } });
		}
		expect(bucket.head).toHaveBeenCalledTimes(2);
		expect(bucket.get).not.toHaveBeenCalled();
		expect(
			warn.mock.calls
				.flat()
				.filter((row) => row?.event === "resolution.epoch_read_failed"),
		).toEqual([
			expect.objectContaining({
				errorCode: "10001",
				messageClass: "internal error",
			}),
		]);

		await vi.advanceTimersByTimeAsync(2_500);
		await expect(resolve()).resolves.toMatchObject({ app: { id: "snapshot" } });
		expect(bucket.get).toHaveBeenCalledExactlyOnceWith(
			"app-resolution/v1/mcp-subdomain%3Aepoch-outage",
		);
		await ctx.drain();
	} finally {
		warn.mockRestore();
	}
});

it("shares the slug snapshot with custom hosts and rejects a reassigned slug", async () => {
	const env = {} as CloudflareEnv;
	const hostname = {
		type: "custom",
		customDomain: "custom.example.com",
	} as const;
	const subdomain = { type: "subdomain", appSlug: "aliased" } as const;
	getByDomain.mockResolvedValue({
		app: { id: "aliased-id", slug: "aliased", domain: "custom.example.com" },
	});
	getBySlugWithTools.mockResolvedValue({
		app: { id: "aliased-id", slug: "aliased", primaryDomain: null },
		tools: [{ id: "tool-id" }],
	});

	const [custom, standard] = await Promise.all([
		resolveAppFromHostname(hostname, env),
		resolveAppFromHostname(subdomain, env),
	]);
	expect(custom?.app.domain).toBe("custom.example.com");
	expect(custom?.tools).toEqual(standard?.tools);
	expect(await resolveAppFromHostname(hostname, env)).toEqual(custom);
	expect(getByDomain).toHaveBeenCalledOnce();
	expect(getBySlugWithTools).toHaveBeenCalledOnce();

	await purgeAppResolutionCacheKeys(env, ["mcp-subdomain:aliased"]);
	getBySlugWithTools.mockResolvedValue({ app: { id: "different-id" } });
	await expect(resolveAppFromHostname(hostname, env)).resolves.toBeNull();
});

it("rejects a snapshot write that lands after a purge", async () => {
	vi.useFakeTimers();
	const host = { type: "subdomain", appSlug: "late-write" } as const;
	const writeStarted = Promise.withResolvers<void>();
	const write = Promise.withResolvers<void>();
	const { bucket, objects } = memoryBucket();
	const put = bucket.put.getMockImplementation()!;
	let blockWrites = false;
	bucket.put.mockImplementation(async (key, value, options) => {
		if (blockWrites && key.startsWith("app-resolution/v1/")) {
			writeStarted.resolve();
			await write.promise;
		}
		return put(key, value, options);
	});
	const env = { AGGREGATE_CACHE: bucket } as unknown as CloudflareEnv;
	const ctx = backgroundTasks();
	const resolve = () => resolveAppFromHostname(host, env, ctx);
	getBySlugWithTools
		.mockResolvedValueOnce({ app: { id: "cold" } })
		.mockResolvedValueOnce({ app: { id: "before" } })
		.mockResolvedValue({ app: { id: "after" } });

	await resolve();
	await ctx.drain();
	await vi.advanceTimersByTimeAsync(61_000);
	blockWrites = true;
	await expect(resolve()).resolves.toMatchObject({ app: { id: "cold" } });
	await vi.advanceTimersByTimeAsync(4_000);
	await expect(resolve()).resolves.toMatchObject({ app: { id: "before" } });

	await writeStarted.promise;
	await purgeAppResolutionCacheKeys(env, ["mcp-subdomain:late-write"]);
	write.resolve();
	await ctx.drain();
	expect(objects.has("app-resolution/v1/mcp-subdomain%3Alate-write")).toBe(
		false,
	);

	await expect(resolve()).resolves.toMatchObject({ app: { id: "after" } });
	await ctx.drain();
	expect(getBySlugWithTools).toHaveBeenCalledTimes(3);
});

it("logs the class of a failed app lookup without its message", async () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		const { bucket } = memoryBucket();
		const env = { AGGREGATE_CACHE: bucket } as unknown as CloudflareEnv;
		getBySlugWithTools.mockRejectedValue(
			new TypeError("fetch failed for secret-fixture"),
		);
		await expect(
			resolveAppFromHostname(
				{ type: "subdomain", appSlug: "lookup-fails" },
				env,
			),
		).rejects.toThrow(TypeError);
		const entry = error.mock.calls
			.map(([fields]) => fields as Record<string, unknown>)
			.find((fields) => fields?.event === "resolution.app_lookup_failed");
		expect(entry).toMatchObject({
			component: "mcp.resolution",
			errorClass: "TypeError",
			messageClass: "fetch failed",
		});
		expect(JSON.stringify(entry)).not.toContain("secret-fixture");
	} finally {
		error.mockRestore();
	}
});

it.each([
	{
		scenario: "a peer stored the snapshot",
		peerWon: true,
		refusals: 1,
		writes: 1,
		failed: false,
	},
	{
		scenario: "the retry succeeds",
		peerWon: false,
		refusals: 1,
		writes: 2,
		failed: false,
	},
	{
		scenario: "the retry fails",
		peerWon: false,
		refusals: 2,
		writes: 2,
		failed: true,
	},
])(
	"handles R2 contention when $scenario",
	async ({ scenario, peerWon, refusals, writes, failed }) => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const { bucket } = memoryBucket();
			const realPut = bucket.put.getMockImplementation()!;
			bucket.put.mockImplementation(async (key, body, options) => {
				if (bucket.put.mock.calls.length > refusals)
					return realPut(key, body, options);
				if (peerWon) await realPut(key, body, options);
				throw new Error(
					"put: Reduce your concurrent request rate for the same object. (10058)",
				);
			});
			const env = { AGGREGATE_CACHE: bucket } as unknown as CloudflareEnv;
			const ctx = backgroundTasks();
			const slug = `write-contention-${scenario.replaceAll(" ", "-")}`;
			getBySlugWithTools.mockResolvedValueOnce({ app: { id: slug } });
			await resolveAppFromHostname(
				{ type: "subdomain", appSlug: slug },
				env,
				ctx,
			);
			await ctx.drain();

			expect(bucket.put).toHaveBeenCalledTimes(writes);
			const failures = warn.mock.calls
				.map(([fields]) => fields as Record<string, unknown>)
				.filter((fields) => fields?.event === "resolution.cache_write_failed");
			expect(failures).toEqual(
				failed
					? [
							expect.objectContaining({
								errorCode: "10058",
								messageClass: "concurrent request rate",
								attempt: 2,
							}),
						]
					: [],
			);
		} finally {
			warn.mockRestore();
		}
	},
);
