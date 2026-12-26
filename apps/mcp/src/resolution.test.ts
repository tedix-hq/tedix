import { afterEach, expect, it, vi } from "vite-plus/test";
import { deferRefreshUntilResponse } from "./foreground-response";
import { resolveAppFromHostname } from "./resolution";
import { purgeAppResolutionCacheKeys } from "./resolution-cache";
import {
	PRE_TOOL_DEADLINE_MS,
	requestPhaseTimings,
	withPreToolDeadline,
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
	vi.restoreAllMocks();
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
				: { etag: body, json: async () => JSON.parse(body) };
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

function subdomainResolver(
	appSlug: string,
	snapshot?: { cachedAt?: number; epoch?: string | null },
) {
	const host = { type: "subdomain", appSlug } as const;
	const { bucket, objects } = memoryBucket();
	if (snapshot)
		objects.set(
			`app-resolution/v1/mcp-subdomain%3A${appSlug}`,
			JSON.stringify({
				cachedAt: snapshot.cachedAt ?? Date.now(),
				app: { app: { id: "snapshot" } },
				epoch: snapshot.epoch ?? null,
			}),
		);
	const env = { AGGREGATE_CACHE: bucket } as unknown as CloudflareEnv;
	const ctx = backgroundTasks();
	return {
		bucket,
		objects,
		env,
		ctx,
		resolve: () => resolveAppFromHostname(host, env, ctx),
	};
}

it("serves a stale app during refresh and renews unchanged snapshots before they expire", async () => {
	vi.useFakeTimers();
	const { bucket, ctx, resolve } = subdomainResolver("swr");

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
	const { env, ctx, resolve } = subdomainResolver("refresh-backoff");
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
	const { env, ctx, resolve } = subdomainResolver("cold-snapshot", {
		cachedAt: Date.now() - 300_000,
	});
	getBySlugWithTools.mockResolvedValue({ app: { id: "live" } });

	// tools/list waits for a live grant but has no pre-tool deadline.
	const authorization = Promise.withResolvers<void>();
	const foreground = deferRefreshUntilResponse(ctx, async () => {
		expect(await resolve()).toMatchObject({ app: { id: "snapshot" } });
		await authorization.promise;
		return new Response();
	});
	await vi.advanceTimersByTimeAsync(0);
	await vi.advanceTimersByTimeAsync(29_000);
	expect(getBySlugWithTools).not.toHaveBeenCalled();
	authorization.resolve();
	await foreground;
	await ctx.drain();
	expect(getBySlugWithTools).toHaveBeenCalledOnce();
	await expect(resolve()).resolves.toMatchObject({ app: { id: "live" } });

	await purgeAppResolutionCacheKeys(env, ["mcp-subdomain:cold-snapshot"]);
	getBySlugWithTools.mockResolvedValue({ app: { id: "after-purge" } });
	const next = resolve();
	await vi.advanceTimersByTimeAsync(0);
	await expect(next).resolves.toMatchObject({ app: { id: "after-purge" } });
});

it("stores a live app only after the request it answers has responded", async () => {
	const { bucket, env, ctx } = subdomainResolver("write-after-response");
	getBySlugWithTools.mockResolvedValueOnce({ app: { id: "live" } });
	await deferRefreshUntilResponse(ctx, async () => {
		await resolveAppFromHostname(
			{ type: "subdomain", appSlug: "write-after-response" },
			env,
			ctx,
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(bucket.put).not.toHaveBeenCalled();
		return new Response();
	});
	await ctx.drain();
	expect(bucket.put).toHaveBeenCalledOnce();
});

it("times the refresh from when it starts, not from the foreground wait", async () => {
	vi.useFakeTimers();
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const { ctx, resolve } = subdomainResolver("slow-foreground", {
		cachedAt: Date.now() - 300_000,
	});
	const refresh = Promise.withResolvers<{ app: { id: string } }>();
	getBySlugWithTools.mockReturnValueOnce(refresh.promise);

	const authorization = Promise.withResolvers<void>();
	const foreground = deferRefreshUntilResponse(ctx, async () => {
		await resolve();
		await authorization.promise;
		return new Response();
	});
	await vi.advanceTimersByTimeAsync(40_000);
	authorization.resolve();
	await foreground;
	await vi.advanceTimersByTimeAsync(25_000);
	refresh.resolve({ app: { id: "live" } });
	await ctx.drain();
	await vi.advanceTimersByTimeAsync(60_000);

	expect(JSON.stringify(error.mock.calls)).not.toContain(
		"step_budget.exceeded",
	);
});

it("resolves live before the pre-tool deadline while a cold epoch read stays pending", async () => {
	vi.useFakeTimers();
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const { bucket, ctx, resolve } = subdomainResolver("slow-epoch", {});
	const head = bucket.head.getMockImplementation()!;
	const marker = Promise.withResolvers<void>();
	bucket.head.mockImplementation(async (key) => {
		if (key.startsWith("app-resolution-epoch/")) await marker.promise;
		return head(key);
	});
	getBySlugWithTools.mockImplementation(async () => {
		await new Promise((done) => setTimeout(done, 2_500));
		return { app: { id: "live" } };
	});

	const cold = withPreToolDeadline(
		ctx as unknown as ExecutionContext,
		async () => {
			const app = await resolve();
			if (!requestPhaseTimings(ctx).reachTool())
				return new Response("deadline", { status: 503 });
			return new Response(app?.app.id);
		},
		() => new Response("deadline", { status: 503 }),
	);
	await vi.advanceTimersByTimeAsync(PRE_TOOL_DEADLINE_MS);
	const response = await cold;
	expect(response.status).toBe(200);
	expect(await response.text()).toBe("live");
	expect(bucket.put).not.toHaveBeenCalled();

	marker.resolve();
	await ctx.drain();
	await expect(resolve()).resolves.toMatchObject({ app: { id: "snapshot" } });
	await vi.advanceTimersByTimeAsync(2_000);
	expect(getBySlugWithTools).toHaveBeenCalledOnce();
	expect(error).not.toHaveBeenCalled();
});

it.each([
	{ epoch: null, expected: "snapshot" },
	{ epoch: "obsolete", expected: "live" },
])(
	"checks the late marker before serving a snapshot ($expected)",
	async ({ epoch, expected }) => {
		vi.useFakeTimers();
		const { bucket, ctx, resolve } = subdomainResolver(
			`late-marker-${expected}`,
			{ epoch },
		);
		const marker = Promise.withResolvers<null>();
		bucket.head.mockReturnValueOnce(marker.promise);
		const live = Promise.withResolvers<{ app: { id: string } }>();
		getBySlugWithTools.mockReturnValueOnce(live.promise);

		const result = resolve();
		await vi.advanceTimersByTimeAsync(1_980);
		expect(getBySlugWithTools).toHaveBeenCalledOnce();
		marker.resolve(null);
		await vi.advanceTimersByTimeAsync(0);
		if (expected === "snapshot")
			await expect(result).resolves.toMatchObject({ app: { id: "snapshot" } });
		// A lookup that lost must stop holding a cold apps/api isolate.
		expect(getBySlugWithTools.mock.lastCall![1].signal.aborted).toBe(
			expected === "snapshot",
		);
		live.resolve({ app: { id: "live" } });
		await expect(result).resolves.toMatchObject({ app: { id: expected } });
		await ctx.drain();
		expect(bucket.put).not.toHaveBeenCalled();
	},
);

it("reads the snapshot beside a slow marker instead of starting a live lookup", async () => {
	vi.useFakeTimers();
	const { bucket, ctx, resolve } = subdomainResolver("parallel-read", {});
	bucket.head.mockImplementationOnce(async () => {
		await new Promise((done) => setTimeout(done, 800));
		return null;
	});
	const get = bucket.get.getMockImplementation()!;
	bucket.get.mockImplementationOnce(async (key) => {
		await new Promise((done) => setTimeout(done, 800));
		return get(key);
	});

	const result = resolve();
	await vi.advanceTimersByTimeAsync(800);
	await expect(result).resolves.toMatchObject({ app: { id: "snapshot" } });
	await ctx.drain();
	expect(getBySlugWithTools).not.toHaveBeenCalled();
});

it.each([
	{ age: "expired", ageMs: 2 * 60 * 60_000, epoch: null, expected: "snapshot" },
	{ age: "too-old", ageMs: 25 * 60 * 60_000, epoch: null, expected: "live" },
	{
		age: "purged",
		ageMs: 2 * 60 * 60_000,
		epoch: "obsolete",
		expected: "live",
	},
])(
	"answers a slow lookup from a snapshot only when it is on the epoch and under a day old ($age)",
	async ({ age, ageMs, epoch, expected }) => {
		vi.useFakeTimers();
		const { bucket, ctx, resolve } = subdomainResolver(`slow-api-${age}`, {
			cachedAt: Date.now() - ageMs,
			epoch,
		});
		const live = Promise.withResolvers<{ app: { id: string } }>();
		getBySlugWithTools.mockReturnValueOnce(live.promise);

		let served: string | undefined;
		const result = resolve().then((app) => (served = app?.app.id));
		await vi.advanceTimersByTimeAsync(1_000);
		expect(served).toBe(expected === "snapshot" ? "snapshot" : undefined);
		live.resolve({ app: { id: "live" } });
		await expect(result).resolves.toBe(expected);

		// The lookup finishes behind the request and replaces the old copy.
		await ctx.drain();
		await expect(resolve()).resolves.toMatchObject({ app: { id: "live" } });
		expect(getBySlugWithTools).toHaveBeenCalledOnce();
		expect(JSON.parse(bucket.put.mock.lastCall![1]).app.app.id).toBe("live");
	},
);

it("does not serve an expired snapshot after a purge during the lookup", async () => {
	vi.useFakeTimers();
	const { env, ctx, resolve } = subdomainResolver("purged-while-slow", {
		cachedAt: Date.now() - 2 * 60 * 60_000,
	});
	const live = Promise.withResolvers<{ app: { id: string } }>();
	getBySlugWithTools.mockReturnValueOnce(live.promise);

	const result = resolve();
	await vi.advanceTimersByTimeAsync(500);
	const purge = purgeAppResolutionCacheKeys(env, [
		"mcp-subdomain:purged-while-slow",
	]);
	await vi.advanceTimersByTimeAsync(1_000);
	live.resolve({ app: { id: "live" } });
	await expect(result).resolves.toMatchObject({ app: { id: "live" } });
	await purge;
	await ctx.drain();
});

it("stores a marker's epoch as metadata without overwriting a newer purge", async () => {
	const key = "app-resolution-epoch/v1/mcp-subdomain%3Alegacy-marker";
	const { bucket, objects, env, ctx, resolve } = subdomainResolver(
		"legacy-marker",
		{ epoch: "current" },
	);
	objects.set(key, JSON.stringify({ epoch: "current" }));
	await expect(resolve()).resolves.toMatchObject({ app: { id: "snapshot" } });
	await ctx.drain();
	expect((await bucket.head(key))?.customMetadata).toEqual({
		epoch: "current",
	});
	const { onlyIf } = bucket.put.mock.lastCall![2]!;
	expect(onlyIf).toEqual({ etagMatches: expect.any(String) });
	await purgeAppResolutionCacheKeys(env, ["mcp-subdomain:legacy-marker"]);
	expect(objects.get(key)).not.toContain("current");
});

it("resolves live during an epoch outage, reports it once, and resumes cache reads on recovery", async () => {
	vi.useFakeTimers();
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const { bucket, ctx, resolve } = subdomainResolver("epoch-outage", {
		epoch: "current",
	});
	await bucket.put(
		"app-resolution-epoch/v1/mcp-subdomain%3Aepoch-outage",
		JSON.stringify({ epoch: "current" }),
		{ customMetadata: { epoch: "current" } },
	);
	bucket.head
		.mockRejectedValueOnce(new Error("internal error (10001)"))
		.mockRejectedValueOnce(new Error("internal error (10001)"));
	getBySlugWithTools.mockResolvedValue({ app: { id: "live" } });

	for (const elapsed of [0, 0, 2_500]) {
		await vi.advanceTimersByTimeAsync(elapsed);
		await expect(resolve()).resolves.toMatchObject({ app: { id: "live" } });
	}
	expect(bucket.head).toHaveBeenCalledTimes(2);
	// The first request reads the snapshot; the rest skip it while markers fail.
	expect(bucket.get).toHaveBeenCalledOnce();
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
	expect(bucket.get).toHaveBeenCalledTimes(2);
	expect(bucket.get).toHaveBeenLastCalledWith(
		"app-resolution/v1/mcp-subdomain%3Aepoch-outage",
	);
	await ctx.drain();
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
	const writeStarted = Promise.withResolvers<void>();
	const write = Promise.withResolvers<void>();
	const { bucket, objects, env, ctx, resolve } =
		subdomainResolver("late-write");
	const put = bucket.put.getMockImplementation()!;
	let blockWrites = false;
	bucket.put.mockImplementation(async (key, value, options) => {
		if (blockWrites && key.startsWith("app-resolution/v1/")) {
			writeStarted.resolve();
			await write.promise;
		}
		return put(key, value, options);
	});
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
	const { resolve } = subdomainResolver("lookup-fails");
	getBySlugWithTools.mockRejectedValue(
		new TypeError("fetch failed for secret-fixture"),
	);
	await expect(resolve()).rejects.toThrow(TypeError);
	const entry = error.mock.calls
		.map(([fields]) => fields as Record<string, unknown>)
		.find((fields) => fields?.event === "resolution.app_lookup_failed");
	expect(entry).toMatchObject({
		component: "mcp.resolution",
		errorClass: "TypeError",
		messageClass: "fetch failed",
	});
	expect(JSON.stringify(entry)).not.toContain("secret-fixture");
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
		const slug = `write-contention-${scenario.replaceAll(" ", "-")}`;
		const { bucket, ctx, resolve } = subdomainResolver(slug);
		const realPut = bucket.put.getMockImplementation()!;
		bucket.put.mockImplementation(async (key, body, options) => {
			if (bucket.put.mock.calls.length > refusals)
				return realPut(key, body, options);
			if (peerWon) await realPut(key, body, options);
			throw new Error(
				"put: Reduce your concurrent request rate for the same object. (10058)",
			);
		});
		getBySlugWithTools.mockResolvedValueOnce({ app: { id: slug } });
		await resolve();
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
	},
);
