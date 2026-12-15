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

it("shares the cold app load and reuses it until the epoch changes", async () => {
	vi.useFakeTimers();
	const host = { type: "subdomain", appSlug: "slow-fence" } as const;
	const headers = Promise.withResolvers<null>();
	const firstApp = Promise.withResolvers<{ app: { id: string } }>();
	const body = Promise.withResolvers<{ epoch: string }>();
	const epochKey = "app-resolution-epoch/v1/mcp-subdomain%3Aslow-fence";
	const get = vi
		.fn(async (key: string) => {
			if (key !== epochKey) return null;
			return { json: () => body.promise };
		})
		.mockReturnValueOnce(headers.promise);
	const put = vi.fn();
	const env = { AGGREGATE_CACHE: { get, put } } as unknown as CloudflareEnv;
	const ctx = backgroundTasks();
	const resolve = () => resolveAppFromHostname(host, env, ctx);
	getBySlugWithTools
		.mockReturnValueOnce(firstApp.promise)
		.mockResolvedValueOnce({ app: { id: "cached" } })
		.mockResolvedValue({ app: { id: "updated" } });

	const cold = Promise.all([resolve(), resolve()]);
	await vi.advanceTimersByTimeAsync(0);
	expect(get).toHaveBeenCalledExactlyOnceWith(epochKey);
	expect(getBySlugWithTools).toHaveBeenCalledOnce();
	firstApp.resolve({ app: { id: "cold" } });
	await expect(cold).resolves.toMatchObject([
		{ app: { id: "cold" } },
		{ app: { id: "cold" } },
	]);
	expect(put).not.toHaveBeenCalled();
	headers.resolve(null);
	await ctx.drain();

	await expect(Promise.all([resolve(), resolve()])).resolves.toMatchObject([
		{ app: { id: "cached" } },
		{ app: { id: "cached" } },
	]);
	await vi.advanceTimersByTimeAsync(3_000);
	await expect(resolve()).resolves.toMatchObject({ app: { id: "cached" } });
	expect(getBySlugWithTools).toHaveBeenCalledTimes(2);
	await vi.advanceTimersByTimeAsync(2_000);
	await expect(Promise.all([resolve(), resolve()])).resolves.toMatchObject([
		{ app: { id: "updated" } },
		{ app: { id: "updated" } },
	]);
	expect(getBySlugWithTools).toHaveBeenCalledTimes(3);
	body.resolve({ epoch: "next" });
	await ctx.drain();
	await expect(resolve()).resolves.toMatchObject({ app: { id: "updated" } });
	await expect(resolve()).resolves.toMatchObject({ app: { id: "updated" } });
	await ctx.drain();
	expect(getBySlugWithTools).toHaveBeenCalledTimes(4);
	expect(put).toHaveBeenCalledTimes(2);
	expect(JSON.parse(put.mock.calls.at(-1)![1]).epoch).toBe("next");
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

it("rejects a late epoch refresh and snapshot write after a purge", async () => {
	vi.useFakeTimers();
	const host = { type: "subdomain", appSlug: "late-write" } as const;
	const write = Promise.withResolvers<void>();
	const refresh = Promise.withResolvers<null>();
	const objects = new Map<string, string>();
	const metadata = new Map<string, Record<string, string>>();
	const readEpochBody = vi.fn(() => {
		throw new Error("The new epoch body should not be read");
	});
	const bucket = {
		get: vi.fn(async (key: string) => {
			const body = objects.get(key);
			if (body === undefined) return null;
			const customMetadata = metadata.get(key);
			return customMetadata
				? { customMetadata, body: new ReadableStream(), json: readEpochBody }
				: { json: async () => JSON.parse(body) };
		}),
		put: async (key: string, value: string, options?: R2PutOptions) => {
			if (key.startsWith("app-resolution/v1/")) await write.promise;
			objects.set(key, value);
			if (options?.customMetadata) metadata.set(key, options.customMetadata);
		},
		delete: async (keys: string[]) => {
			for (const key of keys) objects.delete(key);
		},
	};
	const env = { AGGREGATE_CACHE: bucket } as unknown as CloudflareEnv;
	const ctx = backgroundTasks();
	const resolve = () => resolveAppFromHostname(host, env, ctx);
	getBySlugWithTools
		.mockResolvedValueOnce({ app: { id: "cold" } })
		.mockResolvedValueOnce({ app: { id: "before" } })
		.mockResolvedValue({ app: { id: "after" } });

	await resolve();
	await ctx.drain();
	await expect(resolve()).resolves.toMatchObject({ app: { id: "before" } });
	await vi.advanceTimersByTimeAsync(3_000);
	bucket.get.mockReturnValueOnce(refresh.promise);
	await expect(resolve()).resolves.toMatchObject({ app: { id: "before" } });
	await purgeAppResolutionCacheKeys(env, ["mcp-subdomain:late-write"]);
	write.resolve();
	refresh.resolve(null);
	await ctx.drain();
	expect(objects.has("app-resolution/v1/mcp-subdomain%3Alate-write")).toBe(
		true,
	);

	await expect(resolve()).resolves.toMatchObject({ app: { id: "after" } });
	await ctx.drain();
	await expect(resolveAppFromHostname(host, env)).resolves.toMatchObject({
		app: { id: "after" },
	});
	expect(getBySlugWithTools).toHaveBeenCalledTimes(4);
	expect(readEpochBody).not.toHaveBeenCalled();
});
