import { describe, expect, it, vi } from "vite-plus/test";

import {
	computeClaimsAudit,
	isOAuthClientToken,
	isUserToken,
	reportClaimsAudit,
} from "./jwt";
import type { JWTPayload } from "./types";

const basePayload = {
	iat: 1,
	exp: 2,
	iss: "https://auth.tedix.dev",
	aud: "project",
} satisfies Pick<JWTPayload, "iat" | "exp" | "iss" | "aud">;

describe("JWT token type detection", () => {
	// decisions/agent-capability-mutation-gate.md: an adversarial review of
	// the capability-mutation-gate fix flagged that `isUserToken` proved only
	// "not overtly a tedi token," not "affirmatively a human" — the same
	// failure shape the gate fix itself closed elsewhere. `isM2MToken` assumes
	// a machine client-credentials token never carries `sub`, but Descope's own
	// AIH M2M payload shape is not guaranteed to honor that (see
	// `shouldAttemptAihM2mScopeHydration` in apps/mcp/src/auth-helpers.ts, which
	// keys off `client_id` + no `email` instead of `sub`). A token shaped like
	// that — `client_id` set, `sub` unexpectedly present, no human `email` —
	// must not be classified as a user token even though it is not tagged as a
	// tedi either.
	it("does not classify a client-credentials-shaped token as a user token even if it unexpectedly carries a sub", () => {
		const payload: JWTPayload = {
			...basePayload,
			sub: "aih-m2m-client-record-id",
			client_id: "CI_AIH_M2M",
		};

		expect(isUserToken(payload)).toBe(false);
	});
});

describe("OAuth client token detection", () => {
	it("flags an MCP OAuth token even though its audience includes the project", () => {
		expect(
			isOAuthClientToken({
				...basePayload,
				iss: "https://api.descope.com/v1/apps/agentic/Pproject/RSconnect",
				aud: [
					"https://client.example/oauth-client.json",
					"Pproject",
					"https://connect.example/mcp",
				],
				azp: "https://client.example/oauth-client.json",
				sub: "U123",
				email: "owner@example.com",
			}),
		).toBe(true);
	});
});

describe("computeClaimsAudit", () => {
	const audit = { surface: "mcp:edge", expected: ["P_example"] };
	const issuerFor = (project: string) =>
		`https://api.descope.com/v1/apps/agentic/${project}/RS_connect`;

	it("accepts a Descope app issuer of the configured project", () => {
		expect(
			computeClaimsAudit(
				audit,
				{ iss: issuerFor("P_example"), aud: "P_example" },
				"P_example",
			),
		).toMatchObject({ wouldRejectIssuer: false, wouldReject: false });
	});

	it("flags a Descope app issuer of another project", () => {
		expect(
			computeClaimsAudit(
				audit,
				{ iss: issuerFor("P_other"), aud: "P_example" },
				"P_example",
			),
		).toMatchObject({ wouldRejectIssuer: true, wouldReject: true });
	});
});

describe("reportClaimsAudit", () => {
	it("logs each flagged finding once an hour and never a clean token", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const audit = { surface: "api:example", expected: ["P_example"] };
		const clean = computeClaimsAudit(
			audit,
			{ iss: "P_example", aud: "P_example" },
			"P_example",
		);
		const flagged = computeClaimsAudit(
			audit,
			{ iss: "https://issuer.example" },
			"P_example",
		);

		reportClaimsAudit(clean, 0);
		reportClaimsAudit(flagged, 0);
		reportClaimsAudit(flagged, 1000);
		reportClaimsAudit(flagged, 2000);
		reportClaimsAudit(flagged, 60 * 60 * 1000);

		expect(warn.mock.calls.map(([event]) => event)).toMatchObject([
			{ surface: "api:example", wouldReject: true, repeats: 0 },
			{ surface: "api:example", wouldReject: true, repeats: 2 },
		]);
		warn.mockRestore();
	});
});
