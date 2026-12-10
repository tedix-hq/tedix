import { describe, expect, it } from "vite-plus/test";
import {
	AuthorizationResponseIssError,
	assertAuthorizationResponseIss,
	assertPinnedIssuerMatches,
	IssuerPinDriftError,
} from "./oauth-iss.ts";

const ISSUER = "https://auth.example.com";

describe("assertAuthorizationResponseIss — RFC 9207 decision table", () => {
	it("rejects when iss is present and differs from the expected issuer", () => {
		let thrown: unknown;
		try {
			assertAuthorizationResponseIss({
				expectedIssuer: ISSUER,
				issSupported: false,
				responseIss: "https://evil.example.com",
			});
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(AuthorizationResponseIssError);
		const issError = thrown as AuthorizationResponseIssError;
		expect(issError.code).toBe("iss_mismatch");
		expect(issError.expectedIssuer).toBe(ISSUER);
		expect(issError.responseIss).toBe("https://evil.example.com");
		expect(issError.message).toContain("RFC 9207");
	});

	it("rejects when iss is absent and the AS advertises iss support", () => {
		let thrown: unknown;
		try {
			assertAuthorizationResponseIss({
				expectedIssuer: ISSUER,
				issSupported: true,
				responseIss: null,
			});
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(AuthorizationResponseIssError);
		const issError = thrown as AuthorizationResponseIssError;
		expect(issError.code).toBe("iss_missing");
		expect(issError.responseIss).toBeNull();
	});
});

describe("assertPinnedIssuerMatches — phase 1a issuer-pin drift", () => {
	it("throws a typed drift error when the discovered issuer differs", () => {
		let caught: unknown;
		try {
			assertPinnedIssuerMatches({
				providerId: "linear",
				pinnedIssuer: ISSUER,
				discoveredIssuer: "https://evil.example.com",
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(IssuerPinDriftError);
		const drift = caught as IssuerPinDriftError;
		expect(drift.code).toBe("issuer_pin_drift");
		expect(drift.providerId).toBe("linear");
		expect(drift.pinnedIssuer).toBe(ISSUER);
		expect(drift.discoveredIssuer).toBe("https://evil.example.com");
		expect(drift.message).toMatch(/Refusing to re-provision/);
	});
});
