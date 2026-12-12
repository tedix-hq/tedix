import { afterEach, expect, it, vi } from "vite-plus/test";
import {
	purgeAppResolutionCacheKeys,
	resolveAppFromHostname,
} from "./resolution";

const getBySlugWithTools = vi.hoisted(() => vi.fn());
vi.mock("./lib/api-client", () => ({
	getApiClient: () => ({ apps: { getBySlugWithTools } }),
}));

afterEach(() => {
	vi.useRealTimers();
	vi.resetAllMocks();
});

it("bypasses a slow epoch body and never uses or seeds either cache without a fence", async () => {
	vi.useFakeTimers();
	const host = { type: "subdomain", appSlug: "slow-fence" } as const;
	const epochBody = Promise.withResolvers<null>();
	const get = vi
		.fn()
		.mockResolvedValueOnce(null)
		.mockResolvedValueOnce(null)
		.mockResolvedValue({ json: () => epochBody.promise });
	const put = vi.fn();
	const env = { AGGREGATE_CACHE: { get, put } } as unknown as CloudflareEnv;
	const ctx = { waitUntil: vi.fn() };
	getBySlugWithTools.mockResolvedValueOnce({ app: { id: "cached" } });
	await resolveAppFromHostname(host, env);
	get.mockClear();
	getBySlugWithTools.mockResolvedValueOnce({ app: { id: "live" } });

	const result = resolveAppFromHostname(host, env, ctx);
	await vi.advanceTimersByTimeAsync(200);
	await expect(result).resolves.toMatchObject({ app: { id: "live" } });
	expect(get).toHaveBeenCalledExactlyOnceWith(
		"app-resolution-epoch/v1/mcp-subdomain%3Aslow-fence",
	);
	expect(ctx.waitUntil).not.toHaveBeenCalled();
	expect(put).not.toHaveBeenCalled();
	epochBody.resolve(null);
});

it("returns while the cache write is pending and rejects its old epoch after a purge", async () => {
	const host = { type: "subdomain", appSlug: "late-write" } as const;
	const write = Promise.withResolvers<void>();
	const objects = new Map<string, string>();
	const metadata = new Map<string, Record<string, string>>();
	const readEpochBody = vi.fn(() => {
		throw new Error("The new epoch body should not be read");
	});
	const bucket = {
		get: async (key: string) => {
			const body = objects.get(key);
			if (body === undefined) return null;
			const customMetadata = metadata.get(key);
			return customMetadata
				? { customMetadata, body: new ReadableStream(), json: readEpochBody }
				: { json: async () => JSON.parse(body) };
		},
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
	const ctx = { waitUntil: vi.fn<(promise: Promise<unknown>) => void>() };
	getBySlugWithTools
		.mockResolvedValueOnce({ app: { id: "before" } })
		.mockResolvedValueOnce({ app: { id: "after" } });

	await expect(resolveAppFromHostname(host, env, ctx)).resolves.toMatchObject({
		app: { id: "before" },
	});
	expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
	await purgeAppResolutionCacheKeys(env, ["mcp-subdomain:late-write"]);
	write.resolve();
	await ctx.waitUntil.mock.calls[0]?.[0];
	expect(objects.has("app-resolution/v1/mcp-subdomain%3Alate-write")).toBe(
		true,
	);

	await expect(resolveAppFromHostname(host, env)).resolves.toMatchObject({
		app: { id: "after" },
	});
	expect(getBySlugWithTools).toHaveBeenCalledTimes(2);
	expect(readEpochBody).not.toHaveBeenCalled();
});
