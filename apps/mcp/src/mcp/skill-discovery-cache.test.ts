import { afterEach, expect, it, vi } from "vite-plus/test";
import type { ApiClient } from "../lib/api-client";
import {
	CACHE_TIER_BUDGET_MS,
	StepBudgetExceededError,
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

it("times out a discovery load that never settles and evicts it so the next call retries", async () => {
	vi.useFakeTimers();
	const { input, listByOrg } = fixture();
	listByOrg.mockImplementationOnce(() => new Promise(() => {}));
	const hung = expect(getCachedOrgSkillDiscovery(input)).rejects.toBeInstanceOf(
		StepBudgetExceededError,
	);
	await vi.advanceTimersByTimeAsync(2_500);
	await hung;
	await expect(getCachedOrgSkillDiscovery(input)).resolves.toEqual(emptyPage);
	expect(listByOrg).toHaveBeenCalledTimes(2);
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

it("serves the last confirmed generation while its refresh is slow", async () => {
	vi.useFakeTimers();
	const { input, listByOrg, head, advance } = fixture();
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const first = getCachedOrgSkillDiscovery(input);
	await vi.advanceTimersByTimeAsync(0);
	await first;
	advance(5_001);
	head.mockImplementationOnce(() => new Promise(() => {}));
	const stale = getCachedOrgSkillDiscovery(input);
	await vi.advanceTimersByTimeAsync(2_500);
	await expect(stale).resolves.toEqual(emptyPage);
	expect(listByOrg).toHaveBeenCalledTimes(1);
	expect(error).not.toHaveBeenCalled();
	expect(JSON.stringify(warn.mock.calls)).toContain(
		"skill_discovery.generation_stale_served",
	);
});

it("answers from the last page while a changed generation reloads in the background", async () => {
	const { input, listByOrg, markers, advance } = fixture();
	const waitUntil = vi.fn();
	const ctx = { waitUntil };
	await getCachedOrgSkillDiscovery({ ...input, ctx });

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
	await expect(getCachedOrgSkillDiscovery({ ...input, ctx })).resolves.toEqual(
		emptyPage,
	);
	expect(listByOrg).toHaveBeenCalledTimes(2);
	expect(waitUntil).toHaveBeenCalledTimes(1);
	finish(fresh);
	await waitUntil.mock.calls[0]?.[0];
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
	await vi.advanceTimersByTimeAsync(2_500);
	await expect(stale).resolves.toEqual(emptyPage);
	expect(listByOrg).toHaveBeenCalledTimes(2);
	expect(JSON.stringify(warn.mock.calls)).toContain(
		"skill_discovery.page_stale_served",
	);
});
