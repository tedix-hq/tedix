import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { syncConnectionProviderScopes } from "./connection-providers.ts";

const env = {
	DESCOPE_PROJECT_ID: "project",
	DESCOPE_MANAGEMENT_KEY: "test-key",
	DESCOPE_BASE_URL: "https://auth.example.com",
};
afterEach(() => vi.restoreAllMocks());

describe("provider scope reconciliation", () => {
	it("fails when Descope does not retain the requested scopes", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({
				app: { id: "mail", name: "Mail", defaultScopes: ["old"] },
			}),
		);
		await expect(
			syncConnectionProviderScopes("mail", ["new"], env, false),
		).rejects.toThrow("scope readback failed");
	});
});
