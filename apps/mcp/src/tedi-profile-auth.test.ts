import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const getTedi = vi.fn();

vi.mock("./lib/api-client", () => ({
	getTediProfileApiClient: () => ({ tedis: { get: getTedi } }),
}));

const { resolveTediProfileAuth } = await import("./tedi-profile-auth");

const env = { API_SERVICE: {} as Fetcher };

afterEach(() => {
	getTedi.mockReset();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("resolveTediProfileAuth", () => {
	it("intersects a D1 scope ceiling and carries the exact endpoint ceiling", async () => {
		getTedi.mockResolvedValue({
			mcpCapabilityProfile: "org_admin",
			organizationId: "org-acme",
			toolPolicy: {
				mcpScopes: ["mcp:work.read", "platform:admin"],
				mcpEndpoints: ["support/get"],
			},
		});
		const auth = await resolveTediProfileAuth(env, "worker");
		expect(auth).toMatchObject({
			status: "active",
			scopes: ["mcp:work.read"],
			mcpEndpoints: ["support/get"],
		});
	});

	it("treats a deleted tedi as missing, not as the standard profile", async () => {
		getTedi.mockRejectedValue({ code: "NOT_FOUND", status: 404 });

		await expect(resolveTediProfileAuth(env, "tedi-gone")).resolves.toEqual({
			status: "missing",
		});
		expect(getTedi).toHaveBeenCalledTimes(1);
	});

	it("honors revocation on the retry and on the next request", async () => {
		getTedi
			.mockRejectedValueOnce({ status: 503 })
			.mockRejectedValue({ code: "NOT_FOUND", status: 404 });
		await expect(resolveTediProfileAuth(env, "tedi-1")).resolves.toEqual({
			status: "missing",
		});
		expect(getTedi).toHaveBeenCalledTimes(2);
		await expect(resolveTediProfileAuth(env, "tedi-1")).resolves.toEqual({
			status: "missing",
		});
		expect(getTedi).toHaveBeenCalledTimes(3);
	});
});
