import { afterEach, expect, it, vi } from "vite-plus/test";
import type { ApiClient } from "../lib/api-client";
import {
	CACHE_TIER_BUDGET_MS,
	MAX_CONCURRENT_CACHE_READS,
	StepBudgetExceededError,
	withCacheReadBudget,
} from "../lib/step-budget";
import {
	getCachedOrgSkillDiscovery,
	invalidateOrgSkillDiscovery,
} from "./skill-discovery-cache";

const emptyPage = { entries: [], total: 0 };
function fixture() {
	const ctx = { waitUntil: vi.fn<(task: Promise<unknown>) => void>() };
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	const markers = new Map<string, string>();
	const head = vi.fn(async (key: string) => {
		const value = markers.get(key);
		return value ? { etag: value } : null;
	});
	const put = vi.fn(async (key: string, value: string) => {
		markers.set(key, value);
		return { etag: value };
	});
	const listByOrg = vi.fn(async () => emptyPage);
	const input = {
		orgId: crypto.randomUUID(),
		env: { AGGREGATE_CACHE: { head, put } } as unknown as CloudflareEnv,
		apiClient: { skills: { listByOrg } } as unknown as ApiClient,
	};
	return {
		input,
		ctx,
		warn,
		listByOrg,
		head,
		put,
		advance: (ms: number) => {
			now += ms;
		},
	};
}
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

it("partitions cached pages by organization and reloads expired pages", async () => {
	const { input, listByOrg, advance } = fixture();
	await getCachedOrgSkillDiscovery(input);

	const otherPage = { entries: [], total: 1 };
	listByOrg.mockResolvedValueOnce(otherPage);
	await expect(
		getCachedOrgSkillDiscovery({ ...input, orgId: crypto.randomUUID() }),
	).resolves.toEqual(otherPage);

	advance(60_001);
	const refreshed = { entries: [], total: 2 };
	listByOrg.mockResolvedValueOnce(refreshed);
	await expect(getCachedOrgSkillDiscovery(input)).resolves.toEqual(refreshed);
});

it("preserves the page when the locally written generation is confirmed by storage", async () => {
	const { input, listByOrg, head, advance } = fixture();
	await getCachedOrgSkillDiscovery(input);
	await invalidateOrgSkillDiscovery(input.env, input.orgId);
	const fresh = { entries: [], total: 1 };
	listByOrg.mockResolvedValueOnce(fresh);
	await expect(getCachedOrgSkillDiscovery(input)).resolves.toEqual(fresh);
	expect(head).toHaveBeenCalledTimes(1);

	advance(5_001);
	await expect(getCachedOrgSkillDiscovery(input)).resolves.toEqual(fresh);
	expect(head).toHaveBeenCalledTimes(2);
});

it("evicts discovery before a generation write and again if it times out after a concurrent load", async () => {
	vi.useFakeTimers();
	const { input, listByOrg, put } = fixture();
	const first = getCachedOrgSkillDiscovery(input);
	await vi.advanceTimersByTimeAsync(0);
	await first;
	put.mockImplementationOnce(() => new Promise(() => {}));

	const hung = expect(
		invalidateOrgSkillDiscovery(input.env, input.orgId),
	).rejects.toBeInstanceOf(StepBudgetExceededError);
	await getCachedOrgSkillDiscovery(input);
	const loadsWhileWriting = listByOrg.mock.calls.length;

	await vi.advanceTimersByTimeAsync(CACHE_TIER_BUDGET_MS);
	await hung;
	await getCachedOrgSkillDiscovery(input);
	expect(loadsWhileWriting).toBe(2);
	expect(listByOrg).toHaveBeenCalledTimes(3);
});

it("stops waiting after the request budget and retries once a load that never settles is dropped", async () => {
	vi.useFakeTimers();
	const { input, listByOrg } = fixture();
	listByOrg.mockImplementationOnce(() => new Promise(() => {}));
	const hung = expect(getCachedOrgSkillDiscovery(input)).rejects.toBeInstanceOf(
		StepBudgetExceededError,
	);
	await vi.advanceTimersByTimeAsync(2_550);
	await hung;
	await vi.advanceTimersByTimeAsync(15_000);
	await expect(getCachedOrgSkillDiscovery(input)).resolves.toEqual(emptyPage);
	expect(listByOrg).toHaveBeenCalledTimes(2);
});

it("caches a cold load that outlasts the request budget without logging an error", async () => {
	vi.useFakeTimers();
	const { input, ctx, listByOrg } = fixture();
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const page = { entries: [], total: 3 };
	listByOrg.mockImplementationOnce(
		() => new Promise((resolve) => setTimeout(() => resolve(page), 3_000)),
	);
	const cold = expect(
		getCachedOrgSkillDiscovery({ ...input, ctx }),
	).rejects.toBeInstanceOf(StepBudgetExceededError);
	await vi.advanceTimersByTimeAsync(2_550);
	await cold;
	await vi.advanceTimersByTimeAsync(500);
	await ctx.waitUntil.mock.calls[0]?.[0];
	await expect(getCachedOrgSkillDiscovery({ ...input, ctx })).resolves.toEqual(
		page,
	);
	expect(listByOrg).toHaveBeenCalledTimes(1);
	expect(error).not.toHaveBeenCalled();
});

it("bypasses the page cache after a warm marker refresh fails and redacts the storage error", async () => {
	const { input, ctx, listByOrg, head, advance, warn } = fixture();
	await getCachedOrgSkillDiscovery(input);

	advance(5_001);
	head.mockRejectedValue(new TypeError("bucket unavailable: secret-key"));
	await expect(getCachedOrgSkillDiscovery({ ...input, ctx })).resolves.toEqual(
		emptyPage,
	);
	await ctx.waitUntil.mock.calls[0]?.[0];

	const log = JSON.stringify(warn.mock.calls);
	expect(log).toContain("TypeError");
	expect(log).not.toContain("secret-key");
	const live = { entries: [], total: 1 };
	listByOrg.mockResolvedValueOnce(live);
	await expect(getCachedOrgSkillDiscovery({ ...input, ctx })).resolves.toEqual(
		live,
	);
});

it("shares a cold marker queued behind other cache reads and reuses its page", async () => {
	vi.useFakeTimers();
	const { input, ctx, listByOrg, head } = fixture();
	const holders = Array.from({ length: MAX_CONCURRENT_CACHE_READS }, () =>
		withCacheReadBudget(
			"other_read",
			() => new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
			undefined,
			undefined,
			ctx,
		),
	);
	await vi.advanceTimersByTimeAsync(0);
	head.mockImplementationOnce(
		() =>
			new Promise((resolve) =>
				setTimeout(() => resolve({ etag: "cold" }), 1_900),
			),
	);
	const burst = Promise.all(
		Array.from({ length: 28 }, () =>
			getCachedOrgSkillDiscovery({ ...input, ctx }),
		),
	);
	await vi.advanceTimersByTimeAsync(3_900);
	await Promise.all([...holders, burst]);
	await expect(getCachedOrgSkillDiscovery(input)).resolves.toEqual(emptyPage);
	expect(head).toHaveBeenCalledTimes(1);
	expect(listByOrg).toHaveBeenCalledTimes(1);
});

it("bypasses the page cache on a cold marker timeout and keeps the late etag", async () => {
	vi.useFakeTimers();
	const { input, ctx, listByOrg, head } = fixture();
	head.mockImplementationOnce(
		() =>
			new Promise((resolve) =>
				setTimeout(() => resolve({ etag: "late" }), 6_000),
			),
	);
	const cold = getCachedOrgSkillDiscovery({ ...input, ctx });
	await vi.advanceTimersByTimeAsync(5_000);
	await expect(cold).resolves.toEqual(emptyPage);
	await vi.advanceTimersByTimeAsync(1_000);
	await ctx.waitUntil.mock.calls[0]?.[0];

	const fresh = { entries: [], total: 2 };
	listByOrg.mockResolvedValueOnce(fresh);
	await expect(getCachedOrgSkillDiscovery(input)).resolves.toEqual(fresh);
	await expect(getCachedOrgSkillDiscovery(input)).resolves.toEqual(fresh);
	expect(listByOrg).toHaveBeenCalledTimes(2);
	expect(head).toHaveBeenCalledTimes(1);
});

it("shares a warm marker refresh and serves stale rows until the new generation loads", async () => {
	const { input, ctx, listByOrg, head, advance } = fixture();
	await getCachedOrgSkillDiscovery(input);

	const marker = Promise.withResolvers<{ etag: string }>();
	head.mockReturnValueOnce(marker.promise);
	const fresh = { entries: [], total: 1 };
	const reload = Promise.withResolvers<typeof fresh>();
	listByOrg.mockReturnValueOnce(reload.promise);
	advance(5_001);

	const request = () => getCachedOrgSkillDiscovery({ ...input, ctx });
	await expect(Promise.all([request(), request()])).resolves.toEqual([
		emptyPage,
		emptyPage,
	]);
	marker.resolve({ etag: "remote-write" });
	await ctx.waitUntil.mock.calls[0]?.[0];
	expect(head).toHaveBeenCalledTimes(2);

	await expect(request()).resolves.toEqual(emptyPage);
	reload.resolve(fresh);
	await ctx.waitUntil.mock.calls[1]?.[0];
	await expect(request()).resolves.toEqual(fresh);

	await invalidateOrgSkillDiscovery(input.env, input.orgId);
	await expect(request()).resolves.toEqual(emptyPage);
});

it("falls back to the last page when a reload exceeds its budget", async () => {
	vi.useFakeTimers();
	const { input, listByOrg, advance } = fixture();
	vi.spyOn(console, "error").mockImplementation(() => {});
	const first = getCachedOrgSkillDiscovery(input);
	await vi.advanceTimersByTimeAsync(0);
	await first;
	advance(60_001);
	listByOrg.mockImplementationOnce(() => new Promise(() => {}));
	const stale = getCachedOrgSkillDiscovery(input);
	await vi.advanceTimersByTimeAsync(2_550);
	await expect(stale).resolves.toEqual(emptyPage);
	expect(listByOrg).toHaveBeenCalledTimes(2);
});
