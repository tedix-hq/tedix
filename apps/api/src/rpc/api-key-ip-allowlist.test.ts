import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "./orpc";
import { authenticateApiKey } from "./orpc-authentication";

vi.mock("@tedix/db/queries/api-keys/reads", () => ({
	getApiKeyByHash: vi.fn(async () => ({
		id: "key-example",
		organizationId: "org-example",
		name: "Example key",
		purpose: null,
		status: "active",
		expiresAt: null,
		scopes: null,
		ipAllowlist: ["203.0.113.0/24"],
	})),
	getApiKeyByPreviousHash: vi.fn(async () => null),
}));

vi.mock("../services/request-write-queue", () => ({
	enqueueApiKeyUsage: vi.fn(async () => undefined),
}));

function context(headers: Record<string, string>): BaseContext {
	return {
		headers: new Headers({ "X-API-Key": "sk_example", ...headers }),
		db: {},
		env: {},
	} as unknown as BaseContext;
}

describe("API key IP allowlist", () => {
	it("refuses an allowlisted IP supplied only in X-Forwarded-For", async () => {
		await expect(
			authenticateApiKey(context({ "X-Forwarded-For": "203.0.113.7" })),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("accepts an allowlisted CF-Connecting-IP", async () => {
		const ctx = context({
			"CF-Connecting-IP": "203.0.113.7",
			"X-Forwarded-For": "198.51.100.1",
		});
		await authenticateApiKey(ctx);
		expect(ctx.apiKey?.id).toBe("key-example");
	});
});
