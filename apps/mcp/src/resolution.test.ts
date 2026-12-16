import { afterEach, expect, it, vi } from "vite-plus/test";
import {
	purgeAppResolutionCacheKeys,
	resolveAppFromHostname,
} from "./resolution";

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
		drain: () => Promise.all(pending.splice(0)),
	};
}

function memoryBucket() {
	const objects = new Map<string, string>();
	const metadata = new Map<string, Record<string, string>>();
	const bucket = {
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
			objects.set(key, value);
			if (options?.customMetadata) metadata.set(key, options.customMetadata);
		}),
		delete: async (keys: string[]) => {
			for (const key of keys) objects.delete(key);
		},
	};
	return { bucket, objects };
}

it("serves an expired app while one refresh replaces it", async () => {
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
	expect(getBySlugWithTools).toHaveBeenCalledTimes(2);
	refresh.resolve({ app: { id: "v2" } });
	await ctx.drain();
	await expect(resolve()).resolves.toMatchObject({ app: { id: "v2" } });
	expect(getBySlugWithTools).toHaveBeenCalledTimes(2);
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

	const cold = resolve();
	await vi.advanceTimersByTimeAsync(0);
	await expect(cold).resolves.toMatchObject({ app: { id: "snapshot" } });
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
	const get = bucket.get.getMockImplementation()!;
	bucket.get.mockImplementation(async (key) => {
		if (key.startsWith("app-resolution-epoch/"))
			await new Promise((resolve) => setTimeout(resolve, 5_000));
		return get(key);
	});
	const env = { AGGREGATE_CACHE: bucket } as unknown as CloudflareEnv;
	const cold = resolveAppFromHostname(host, env, backgroundTasks());
	await vi.advanceTimersByTimeAsync(5_000);
	await expect(cold).resolves.toMatchObject({ app: { id: "snapshot" } });
	expect(getBySlugWithTools).not.toHaveBeenCalled();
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
	const write = Promise.withResolvers<void>();
	const { bucket, objects } = memoryBucket();
	const put = bucket.put.getMockImplementation()!;
	let blockWrites = false;
	bucket.put.mockImplementation(async (key, value, options) => {
		if (blockWrites && key.startsWith("app-resolution/v1/"))
			await write.promise;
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
	await vi.advanceTimersByTimeAsync(0);
	await expect(resolve()).resolves.toMatchObject({ app: { id: "before" } });

	await purgeAppResolutionCacheKeys(env, ["mcp-subdomain:late-write"]);
	write.resolve();
	await ctx.drain();
	expect(objects.has("app-resolution/v1/mcp-subdomain%3Alate-write")).toBe(
		true,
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

it("retries a refused snapshot write once and names the error when it still fails", async () => {
	vi.useFakeTimers();
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const refused = () =>
			new Error(
				"put: Reduce your concurrent request rate for the same object. (10058)",
			);
		const resolveWith = async (slug: string, puts: number) => {
			const { bucket, objects } = memoryBucket();
			const realPut = bucket.put.getMockImplementation()!;
			for (let i = 0; i < puts; i++)
				bucket.put.mockRejectedValueOnce(refused());
			bucket.put.mockImplementation(realPut);
			const env = { AGGREGATE_CACHE: bucket } as unknown as CloudflareEnv;
			const ctx = backgroundTasks();
			getBySlugWithTools.mockResolvedValueOnce({ app: { id: slug } });
			const cold = resolveAppFromHostname(
				{ type: "subdomain", appSlug: slug },
				env,
				ctx,
			);
			await vi.advanceTimersByTimeAsync(0);
			await cold;
			const drained = ctx.drain();
			await vi.advanceTimersByTimeAsync(3_000);
			await drained;
			return objects;
		};
		const written = (objects: Map<string, string>) =>
			[...objects.keys()].some((key) => key.startsWith("app-resolution/"));
		const failures = () =>
			warn.mock.calls
				.map(([fields]) => fields as Record<string, unknown>)
				.filter((fields) => fields?.event === "resolution.cache_write_failed");

		expect(written(await resolveWith("write-retry", 1))).toBe(true);
		expect(failures()).toHaveLength(0);

		expect(written(await resolveWith("write-refused", 2))).toBe(false);
		expect(failures()).toHaveLength(1);
		expect(failures()[0]).toMatchObject({
			errorCode: "10058",
			messageClass: "concurrent request rate",
			errorClass: "Error",
			attempt: 2,
		});
	} finally {
		warn.mockRestore();
	}
});
