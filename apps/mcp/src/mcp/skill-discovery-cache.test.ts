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
		listByOrg,
		head,
		markers,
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

it("coalesces concurrent discovery across requests, partitions organizations, and expires rows", async () => {
	const { input, listByOrg, head, advance } = fixture();
	await Promise.all(
		Array.from({ length: 20 }, () => getCachedOrgSkillDiscovery({ ...input })),
	);
	expect(head).toHaveBeenCalledTimes(1);
	expect(listByOrg).toHaveBeenCalledTimes(1);
	expect(listByOrg).toHaveBeenCalledWith({
		visibility: "org",
		summary: true,
		excludeDrafts: true,
		limit: 200,
	});
	await getCachedOrgSkillDiscovery({ ...input, orgId: crypto.randomUUID() });
	expect(listByOrg).toHaveBeenCalledTimes(2);
	advance(60_001);
	await getCachedOrgSkillDiscovery(input);
	expect(listByOrg).toHaveBeenCalledTimes(3);
});

it("reuses the written generation and refreshes discovery after a remote marker change", async () => {
	const { input, listByOrg, head, markers, advance } = fixture();
	await getCachedOrgSkillDiscovery(input);
	await invalidateOrgSkillDiscovery(input.env, input.orgId);
	await getCachedOrgSkillDiscovery(input);
	expect(head).toHaveBeenCalledTimes(1);
	expect(listByOrg).toHaveBeenCalledTimes(2);

	advance(5_001);
	await getCachedOrgSkillDiscovery(input);
	expect(listByOrg).toHaveBeenCalledTimes(2);

	markers.set(`skill-discovery/v1/${input.orgId}`, "remote-write");
	advance(5_001);
	await getCachedOrgSkillDiscovery(input);
	expect(listByOrg).toHaveBeenCalledTimes(3);
});

it("evicts discovery when the generation write fails", async () => {
	const { input, listByOrg, put } = fixture();
	await getCachedOrgSkillDiscovery(input);
	put.mockRejectedValueOnce(new Error("bucket unavailable"));

	await expect(
		invalidateOrgSkillDiscovery(input.env, input.orgId),
	).rejects.toThrow("bucket unavailable");
	await getCachedOrgSkillDiscovery(input);
	expect(listByOrg).toHaveBeenCalledTimes(2);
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
	vi.spyOn(console, "warn").mockImplementation(() => {});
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
	const { input, listByOrg } = fixture();
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const waitUntil = vi.fn();
	const ctx = { waitUntil };
	const page = { entries: [], total: 3 };
	listByOrg.mockImplementationOnce(
		() => new Promise((resolve) => setTimeout(() => resolve(page), 3_000)),
	);
	const cold = expect(
		getCachedOrgSkillDiscovery({ ...input, ctx }),
	).rejects.toBeInstanceOf(StepBudgetExceededError);
	await vi.advanceTimersByTimeAsync(2_550);
	await cold;
	expect(waitUntil).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(500);
	await waitUntil.mock.calls[0]?.[0];
	await expect(getCachedOrgSkillDiscovery({ ...input, ctx })).resolves.toEqual(
		page,
	);
	expect(listByOrg).toHaveBeenCalledTimes(1);
	expect(error).not.toHaveBeenCalled();
	expect(JSON.stringify(warn.mock.calls)).toContain(
		"skill_discovery.load_deferred",
	);
});

it("logs one warning with the error class when the generation read fails", async () => {
	const { input, listByOrg, head } = fixture();
	head.mockRejectedValue(new TypeError("bucket unavailable: secret-key"));
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	await getCachedOrgSkillDiscovery(input);
	expect(listByOrg).toHaveBeenCalledTimes(1);
	expect(warn).toHaveBeenCalledTimes(1);
	const line = JSON.stringify(warn.mock.calls[0]);
	expect(line).toContain("skill_discovery.generation_unavailable");
	expect(line).toContain("TypeError");
	expect(line).not.toContain("secret-key");
});

it("serves a warm generation immediately and coalesces its slow refresh", async () => {
	vi.useFakeTimers();
	const { input, listByOrg, head, advance } = fixture();
	const ctx = { waitUntil: vi.fn() };
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const first = getCachedOrgSkillDiscovery(input);
	await vi.advanceTimersByTimeAsync(0);
	await first;

	advance(5_001);
	head.mockImplementationOnce(
		() =>
			new Promise((resolve) => setTimeout(() => resolve({ etag: "new" }), 500)),
	);
	await expect(getCachedOrgSkillDiscovery({ ...input, ctx })).resolves.toEqual(
		emptyPage,
	);
	await expect(getCachedOrgSkillDiscovery({ ...input, ctx })).resolves.toEqual(
		emptyPage,
	);
	expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
	expect(listByOrg).toHaveBeenCalledTimes(1);

	await vi.advanceTimersByTimeAsync(500);
	await ctx.waitUntil.mock.calls[0]?.[0];
	await expect(getCachedOrgSkillDiscovery(input)).resolves.toEqual(emptyPage);
	expect(head).toHaveBeenCalledTimes(2);
	expect(listByOrg).toHaveBeenCalledTimes(2);
	expect(warn).not.toHaveBeenCalled();
});

it("bypasses the page cache after a warm marker refresh fails", async () => {
	const { input, listByOrg, head, advance } = fixture();
	const ctx = { waitUntil: vi.fn() };
	vi.spyOn(console, "warn").mockImplementation(() => {});
	await getCachedOrgSkillDiscovery(input);

	advance(5_001);
	head.mockRejectedValue(new Error("bucket unavailable"));
	await expect(getCachedOrgSkillDiscovery({ ...input, ctx })).resolves.toEqual(
		emptyPage,
	);
	await ctx.waitUntil.mock.calls[0]?.[0];

	const live = { entries: [], total: 1 };
	listByOrg.mockResolvedValueOnce(live);
	await expect(getCachedOrgSkillDiscovery({ ...input, ctx })).resolves.toEqual(
		live,
	);
	expect(head).toHaveBeenCalledTimes(3);
});

it("shares a cold marker queued behind other cache reads and reuses its page", async () => {
	vi.useFakeTimers();
	const { input, listByOrg, head } = fixture();
	const ctx = { waitUntil: vi.fn() };
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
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
	expect(warn).not.toHaveBeenCalled();
});

it("bypasses the page cache on a cold marker timeout and keeps the late etag", async () => {
	vi.useFakeTimers();
	const { input, listByOrg, head } = fixture();
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const ctx = { waitUntil: vi.fn() };
	head.mockImplementationOnce(
		() =>
			new Promise((resolve) =>
				setTimeout(() => resolve({ etag: "late" }), 6_000),
			),
	);
	const cold = getCachedOrgSkillDiscovery({ ...input, ctx });
	await vi.advanceTimersByTimeAsync(5_000);
	await expect(cold).resolves.toEqual(emptyPage);
	expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(1_000);
	await ctx.waitUntil.mock.calls[0]?.[0];

	const fresh = { entries: [], total: 2 };
	listByOrg.mockResolvedValueOnce(fresh);
	await expect(getCachedOrgSkillDiscovery(input)).resolves.toEqual(fresh);
	await expect(getCachedOrgSkillDiscovery(input)).resolves.toEqual(fresh);
	expect(listByOrg).toHaveBeenCalledTimes(2);
	expect(head).toHaveBeenCalledTimes(1);
	expect(error).not.toHaveBeenCalled();
});

it("answers from the last page while a changed generation reloads in the background", async () => {
	const { input, listByOrg, markers, advance } = fixture();
	const waitUntil = vi.fn();
	const ctx = { waitUntil };
	await getCachedOrgSkillDiscovery({ ...input, ctx });
	waitUntil.mockClear();

	const fresh = { entries: [], total: 1 };
	let finish!: (page: typeof fresh) => void;
	listByOrg.mockImplementationOnce(
		() => new Promise((resolve) => (finish = resolve)),
	);
	markers.set(`skill-discovery/v1/${input.orgId}`, "remote-write");
	advance(5_001);
	await expect(getCachedOrgSkillDiscovery({ ...input, ctx })).resolves.toEqual(
		emptyPage,
	);
	await waitUntil.mock.calls[0]?.[0];
	await expect(getCachedOrgSkillDiscovery({ ...input, ctx })).resolves.toEqual(
		emptyPage,
	);
	expect(listByOrg).toHaveBeenCalledTimes(2);
	expect(waitUntil).toHaveBeenCalledTimes(2);
	finish(fresh);
	await waitUntil.mock.calls[1]?.[0];
	await expect(getCachedOrgSkillDiscovery({ ...input, ctx })).resolves.toEqual(
		fresh,
	);

	// The writing isolate never answers from its pre-write page.
	await invalidateOrgSkillDiscovery(input.env, input.orgId);
	await expect(getCachedOrgSkillDiscovery({ ...input, ctx })).resolves.toEqual(
		emptyPage,
	);
	expect(listByOrg).toHaveBeenCalledTimes(3);
});

it("falls back to the last page when a reload exceeds its budget", async () => {
	vi.useFakeTimers();
	const { input, listByOrg, advance } = fixture();
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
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
	expect(JSON.stringify(warn.mock.calls)).toContain(
		"skill_discovery.page_stale_served",
	);
});
