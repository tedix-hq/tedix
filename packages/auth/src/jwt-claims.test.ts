import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

let verifiedClaims: Record<string, unknown> = {};

vi.mock("@descope/node-sdk", () => ({
	default: () => ({
		httpClient: {
			get: async () => Response.json({ keys: [{ kid: "K1", kty: "RSA" }] }),
		},
		validateSession: async () => ({ jwt: "token", token: verifiedClaims }),
	}),
}));

const { validateToken } = await import("./jwt");

const now = Math.floor(Date.now() / 1000);
/** Only the header is read before the mocked SDK verifies the token. */
const TOKEN = `${btoa(JSON.stringify({ alg: "RS256", kid: "K1" }))}.e30.sig`;

describe("validateToken claim shaping", () => {
	beforeEach(() => {
		verifiedClaims = {};
	});

	it("rejects verified claims without an issuer", async () => {
		verifiedClaims = { sub: "U1", exp: now + 60 };

		await expect(
			validateToken(TOKEN, { projectId: "P_example" }),
		).rejects.toMatchObject({ code: "CLAIM_VALIDATION_FAILED" });
	});
});
