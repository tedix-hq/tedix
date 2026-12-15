import { describe, expect, it, vi } from "vite-plus/test";
import { resolvePrimaryTedi } from "./mcp-request-tedis";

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
