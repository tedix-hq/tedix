import { describe, expect, it, vi } from "vite-plus/test";
import {
	CONTEXT_CACHE_TTL_MS,
	createCacheTrace,
	KernelContextCache,
} from "./context-cache";

const ORG = "org-1";

function clockedCache(start = 1_000_000) {
	let now = start;
	const cache = new KernelContextCache({ now: () => now });
	return { cache, advance: (ms: number) => (now += ms) };
}

describe("KernelContextCache", () => {
	it("misses every key of the org after invalidation, and only that org", async () => {
		const { cache } = clockedCache();
		const read = vi.fn(async () => "v");
		await cache.read(ORG, "tedis", read);
		await cache.read(ORG, "apps", read);
		await cache.read("org-2", "tedis", read);
		expect(read).toHaveBeenCalledTimes(3);

		cache.invalidate(ORG);
		const trace = createCacheTrace();
		await cache.read(ORG, "tedis", read, trace);
		await cache.read(ORG, "apps", read, trace);
		await cache.read("org-2", "tedis", read, trace);

		expect(read).toHaveBeenCalledTimes(5);
		expect(trace.misses).toEqual(["tedis", "apps"]);
		expect(trace.hits).toEqual(["tedis"]);
	});

	it("does not mark a value current when a write landed during the read", async () => {
		const { cache } = clockedCache();
		let release!: (value: string) => void;
		const read = vi
			.fn<() => Promise<string>>()
			.mockImplementationOnce(
				() =>
					new Promise<string>((resolve) => {
						release = resolve;
					}),
			)
			.mockResolvedValueOnce("after-write");
		const pending = cache.read(ORG, "k", read);
		cache.invalidate(ORG);
		release("before-write");
		expect(await pending).toBe("before-write");
		expect(await cache.read(ORG, "k", read)).toBe("after-write");
	});

	it("rejects stale fallback when invalidation lands during a failing refresh", async () => {
		const { cache, advance } = clockedCache();
		await cache.read(ORG, "k", async () => "before-write");
		advance(CONTEXT_CACHE_TTL_MS + 1);
		let rejectRefresh!: (reason: Error) => void;
		const trace = createCacheTrace();
		const pending = cache.read(
			ORG,
			"k",
			() => new Promise<string>((_, reject) => (rejectRefresh = reject)),
			trace,
		);
		cache.invalidate(ORG);
		rejectRefresh(new Error("D1 unavailable"));
		await expect(pending).rejects.toThrow("D1 unavailable");
		expect(trace.stale).toEqual([]);
	});
});
