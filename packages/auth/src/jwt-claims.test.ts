import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

let verifiedClaims: Record<string, unknown> = {};

vi.mock("@descope/node-sdk", () => ({
	default: () => ({
		validateSession: async () => ({ jwt: "token", token: verifiedClaims }),
	}),
}));

const { validateToken } = await import("./jwt");

const now = Math.floor(Date.now() / 1000);

describe("validateToken claim shaping", () => {
	beforeEach(() => {
		verifiedClaims = {};
	});

	it("rejects verified claims without an issuer", async () => {
		verifiedClaims = { sub: "U1", exp: now + 60 };

		await expect(
			validateToken("token", { projectId: "P_example" }),
		).rejects.toMatchObject({ code: "CLAIM_VALIDATION_FAILED" });
	});
});
