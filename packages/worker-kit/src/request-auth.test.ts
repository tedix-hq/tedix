import { describe, expect, it } from "vite-plus/test";
import {
	applyInboundTrustHeaderHygiene,
	applyOperatorConsentHeaderHygiene,
	INTERNAL_TRUST_HEADERS,
	isServiceBinding,
	OPERATOR_CONSENT_HEADER,
	PLATFORM_CALLER_HEADER,
	PLATFORM_CALLER_TEDI_EDGE,
	secureEqual,
} from "./request-auth";

describe("applyOperatorConsentHeaderHygiene", () => {
	it("never lets an inbound marker survive, even on internal hops", () => {
		const headers = new Headers({
			[PLATFORM_CALLER_HEADER]: PLATFORM_CALLER_TEDI_EDGE,
		});
		applyOperatorConsentHeaderHygiene(headers, true);
		expect(headers.has(PLATFORM_CALLER_HEADER)).toBe(false);
	});
});

describe("applyInboundTrustHeaderHygiene", () => {
	it("strips every internal-trust marker from external ingress", () => {
		const headers = new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Caller-Type": "mcp-edge-external-agent",
			"X-Tedix-Tedi-Id": "tedi-victim",
			"X-Tedix-Tedi-Scopes": "platform:admin",
			"X-Tedix-Acting-User": "U-attacker",
			"X-Tedix-Tenant-Id": "T-evil",
			"X-Tedix-Admin-Token": "forged",
			"X-Tedix-External-Agent-Principal-Id": "P-forged",
			"x-tedix-auth-type": "service",
			[OPERATOR_CONSENT_HEADER]: '{"v":1}',
			[PLATFORM_CALLER_HEADER]: PLATFORM_CALLER_TEDI_EDGE,
			Authorization: "Bearer user-jwt",
			Cookie: "DS=session",
			"Content-Type": "application/json",
		});
		applyInboundTrustHeaderHygiene(headers, false);
		for (const name of INTERNAL_TRUST_HEADERS) {
			expect(headers.has(name)).toBe(false);
		}
		expect(headers.has("x-tedix-auth-type")).toBe(false);
		expect(headers.has("X-Tedix-External-Agent-Principal-Id")).toBe(false);
		expect(headers.get("Authorization")).toBe("Bearer user-jwt");
		expect(headers.get("Cookie")).toBe("DS=session");
		expect(headers.get("Content-Type")).toBe("application/json");
	});

	it("makes a browser-forged service-binding claim resolve as a NON-binding (user) request", () => {
		// A browser forges the master trust flag. Relayed by a proxy over an
		// internal binding, the downstream would trust the forged identity
		// headers as a service call.
		const forged = new Headers({ "X-Service-Binding": "true" });
		expect(isServiceBinding(forged)).toBe(true);
		// After ingress hygiene the flag is gone, so the downstream falls through
		// to user-JWT auth (authType="user"), never the service-binding branch.
		applyInboundTrustHeaderHygiene(forged, false);
		expect(isServiceBinding(forged)).toBe(false);
	});
});

describe("secureEqual", () => {
	it("rejects mismatches and empty configuration", async () => {
		await expect(secureEqual("wrong", "secret")).resolves.toBe(false);
		await expect(secureEqual("", "")).resolves.toBe(false);
		await expect(secureEqual("anything", undefined)).resolves.toBe(false);
	});
});
