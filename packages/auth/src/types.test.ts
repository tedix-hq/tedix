import { describe, expect, it } from "vite-plus/test";
import type { JWTPayload } from "./types";
import {
	hasStepUpClaim,
	isPlatformPrincipal,
	resolveTenantOverride,
} from "./types";

const basePayload = {
	sub: "user_123",
	iat: 1,
	exp: 2,
	iss: "https://auth.tedix.dev",
	aud: "project",
} satisfies JWTPayload;

describe("isPlatformPrincipal", () => {
	it("does not grant platform authority to a verified browser agent seat", () => {
		expect(
			isPlatformPrincipal({
				authType: "user",
				user: {
					...basePayload,
					sub: "juniper",
					roles: ["platform-admin"],
					scopes: ["platform:admin"],
				},
				browserAgentSeat: { userId: "juniper" },
			}),
		).toBe(false);
	});
});

describe("hasStepUpClaim", () => {
	it("does not accept a truthy non-boolean claim", () => {
		// Descope emits a real boolean. A string "true" reaching here would mean
		// the claim came from somewhere else, so refuse it rather than coerce.
		expect(
			hasStepUpClaim({ ...basePayload, su: "true" } as unknown as JWTPayload),
		).toBe(false);
		expect(
			hasStepUpClaim({ ...basePayload, su: 1 } as unknown as JWTPayload),
		).toBe(false);
	});
});

describe("resolveTenantOverride", () => {
	const inTenant = { ...basePayload, dct: "org_a" } satisfies JWTPayload;

	it("flags an override addressing a different tenant", () => {
		expect(resolveTenantOverride(inTenant, "org_b")).toEqual({
			tenantId: "org_b",
			isCrossTenantOverride: true,
		});
	});
});
