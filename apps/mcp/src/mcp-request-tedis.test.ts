import { describe, expect, it, vi } from "vite-plus/test";
import { resolvePrimaryTedi } from "./mcp-request-tedis";
import { UPSTREAM_ATTEMPT_TIMEOUT_MS } from "./upstream";

const { list, getApiClient } = vi.hoisted(() => {
	const list = vi.fn();
	return { list, getApiClient: vi.fn(() => ({ tedis: { list } })) };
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
