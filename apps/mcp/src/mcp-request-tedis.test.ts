import { describe, expect, it, vi } from "vite-plus/test";
import {
	hydrateAggregateRuntimeKinds,
	RUNTIME_META_FRESH_MS,
	RUNTIME_META_MAX_STALE_MS,
	resolvePrimaryTedi,
} from "./mcp-request-tedis";
import { UPSTREAM_ATTEMPT_TIMEOUT_MS } from "./upstream";

const { list, listRuntimeMetaBySlugs, getApiClient } = vi.hoisted(() => {
	const list = vi.fn();
	const listRuntimeMetaBySlugs = vi.fn();
	return {
		list,
		listRuntimeMetaBySlugs,
		getApiClient: vi.fn(() => ({ tedis: { list, listRuntimeMetaBySlugs } })),
	};
});
vi.mock("./lib/api-client", () => ({ getApiClient }));

const env = { API_SERVICE: {} } as CloudflareEnv;

describe("resolvePrimaryTedi", () => {
	it("finds the person's own tedi past the first roster page instead of the org tedi", async () => {
		const orgTedi = { id: "tedi-org", scope: "organization", status: "active" };
		const filler = Array.from({ length: 99 }, (_, i) => ({
			id: `tedi-${i}`,
			scope: "personal",
			status: "active",
			ownerUserId: `someone-${i}`,
		}));
		const own = {
			id: "tedi-own",
			scope: "personal",
			status: "active",
			ownerUserId: "user-late",
		};
		list.mockImplementation(async ({ offset = 0 }: { offset?: number }) =>
			offset === 0
				? {
						data: [orgTedi, ...filler],
						pagination: { limit: 100, offset, total: 101, hasMore: true },
					}
				: {
						data: [own],
						pagination: { limit: 100, offset, total: 101, hasMore: false },
					},
		);

		await expect(
			resolvePrimaryTedi(env, "user-late", "org-paged"),
		).resolves.toBe("tedi-own");
		expect(list).toHaveBeenCalledTimes(2);
	});

	it("returns null within the step budget when a later roster page hangs", async () => {
		list.mockReset();
		list
			.mockResolvedValueOnce({
				data: [{ id: "shared", scope: "organization", status: "active" }],
				pagination: { hasMore: true },
			})
			.mockReturnValueOnce(new Promise(() => {}));

		vi.useFakeTimers();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const resolution = resolvePrimaryTedi(env, "user-hung", "org-hung");
			await vi.advanceTimersByTimeAsync(UPSTREAM_ATTEMPT_TIMEOUT_MS);
			await expect(resolution).resolves.toBeNull();
			expect(list).toHaveBeenCalledTimes(2);
			const warning = JSON.stringify(warn.mock.calls);
			expect(warning).toContain("router.primary_tedi_resolution_failed");
			expect(warning).not.toMatch(/user-hung|org-hung/);
		} finally {
			warn.mockRestore();
			error.mockRestore();
			vi.useRealTimers();
		}
	});

	it("stops at the page limit without using a fallback from a partial roster", async () => {
		list.mockReset();
		list.mockImplementation(async ({ offset }: { offset: number }) => ({
			data: [{ id: "shared", scope: "organization", status: "active" }],
			pagination: { hasMore: offset < 10 },
		}));

		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await expect(
				resolvePrimaryTedi(env, "user-capped", "org-capped"),
			).resolves.toBeNull();
			expect(list).toHaveBeenCalledTimes(10);
		} finally {
			warn.mockRestore();
		}
	});

	it("logs a roster miss without identifying the caller or organization", async () => {
		list.mockReset();
		list.mockResolvedValue({ data: [] });

		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await expect(
				resolvePrimaryTedi(env, "user-missing", "org-missing"),
			).resolves.toBeNull();
			const warning = JSON.stringify(warn.mock.calls);
			expect(warning).toContain("router.primary_tedi_not_found");
			expect(warning).toContain('"tediCount":0');
			expect(warning).not.toMatch(/user-missing|org-missing/);
		} finally {
			warn.mockRestore();
		}
	});

	it("evicts the oldest user after 200 resolutions within the cache lifetime", async () => {
		list.mockReset();
		list.mockResolvedValue({
			data: [{ id: "shared", status: "active", scope: "organization" }],
		});
		const resolve = (user: number) =>
			resolvePrimaryTedi(env, `user-${user}`, "org-bounded");

		for (let user = 0; user <= 200; user++) {
			await resolve(user);
		}
		await resolve(1);
		await resolve(200);
		expect(list).toHaveBeenCalledTimes(201);
		expect(await resolve(0)).toBe("shared");
		expect(list).toHaveBeenCalledTimes(202);
	});
});

describe("hydrateAggregateRuntimeKinds", () => {
	const row = (slug: string, status = "active") => ({
		slug,
		id: `${slug}-id`,
		organizationId: "org-1",
		runtimeKind: "agent",
		runtimeState: "active",
		status,
	});

	it("shares one lookup per slug set across concurrent and repeated builds", async () => {
		listRuntimeMetaBySlugs.mockReset();
		listRuntimeMetaBySlugs.mockResolvedValue({
			data: [row("cache-a"), row("cache-b", "paused")],
		});
		const entries = [
			{ slug: "cache-a", namespace: "a" },
			{ slug: "cache-b", namespace: "b" },
		];
		const reversed = [...entries].reverse();

		const results = await Promise.all([
			hydrateAggregateRuntimeKinds(entries, env),
			hydrateAggregateRuntimeKinds(reversed, env),
		]);
		await hydrateAggregateRuntimeKinds(entries, env);

		expect(listRuntimeMetaBySlugs).toHaveBeenCalledTimes(1);
		for (const hydrated of results) {
			expect(hydrated).toEqual([
				{
					slug: "cache-a",
					namespace: "a",
					tediId: "cache-a-id",
					organizationId: "org-1",
					runtimeKind: "agent",
				},
			]);
		}
	});

	it("keeps the fail-safe on failure and retries instead of caching it", async () => {
		listRuntimeMetaBySlugs.mockReset();
		listRuntimeMetaBySlugs.mockRejectedValueOnce(new Error("api down"));
		listRuntimeMetaBySlugs.mockResolvedValueOnce({
			data: [row("retry-a", "paused")],
		});
		const entries = [{ slug: "retry-a", namespace: "a" }];
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(await hydrateAggregateRuntimeKinds(entries, env)).toEqual([
				{ slug: "retry-a", namespace: "a", runtimeKind: "agent" },
			]);
		} finally {
			warn.mockRestore();
		}
		expect(await hydrateAggregateRuntimeKinds(entries, env)).toEqual([]);
		expect(listRuntimeMetaBySlugs).toHaveBeenCalledTimes(2);
	});

	it("serves stale rows without waiting for a slow refresh, then drops them", async () => {
		listRuntimeMetaBySlugs.mockReset();
		listRuntimeMetaBySlugs.mockResolvedValueOnce({ data: [row("stale-a")] });
		const entries = [{ slug: "stale-a", namespace: "a" }];
		const hydrated = {
			slug: "stale-a",
			namespace: "a",
			tediId: "stale-a-id",
			organizationId: "org-1",
			runtimeKind: "agent",
		};
		vi.useFakeTimers();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(await hydrateAggregateRuntimeKinds(entries, env)).toEqual([
				hydrated,
			]);
			vi.advanceTimersByTime(RUNTIME_META_FRESH_MS);
			listRuntimeMetaBySlugs.mockReturnValueOnce(new Promise(() => {}));
			expect(await hydrateAggregateRuntimeKinds(entries, env)).toEqual([
				hydrated,
			]);
			expect(listRuntimeMetaBySlugs).toHaveBeenCalledTimes(2);

			// Past the stale bound a request waits for current rows again.
			await vi.advanceTimersByTimeAsync(RUNTIME_META_MAX_STALE_MS);
			listRuntimeMetaBySlugs.mockResolvedValueOnce({
				data: [row("stale-a", "paused")],
			});
			expect(await hydrateAggregateRuntimeKinds(entries, env)).toEqual([]);
		} finally {
			warn.mockRestore();
			error.mockRestore();
			vi.useRealTimers();
		}
	});
});
