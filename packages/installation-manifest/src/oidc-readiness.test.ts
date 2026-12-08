import { describe, expect, test } from "bun:test";
import { preflightOidcIdentity } from "./oidc-readiness";

const issuer = "https://id.example.eu/realms/tedix";
function keycloak(over: Record<string, unknown> = {}, keys = [{ kid: "k" }]) {
	return (async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.endsWith("/certs")) return Response.json({ keys });
		return Response.json({
			issuer,
			authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
			token_endpoint: `${issuer}/protocol/openid-connect/token`,
			jwks_uri: `${issuer}/protocol/openid-connect/certs`,
			grant_types_supported: ["authorization_code", "refresh_token"],
			code_challenge_methods_supported: ["S256", "plain"],
			...over,
		});
	}) as typeof fetch;
}
const base = { issuer, osUrl: "https://os.example.eu" };

describe("OIDC (Keycloak) identity readiness", () => {
	test("passes for a realm with code flow, PKCE S256, keys and a registered redirect", async () => {
		const report = await preflightOidcIdentity({
			...base,
			registeredRedirectUris: ["https://os.example.eu/login"],
			fetchImplementation: keycloak(),
		});
		expect(report.ok).toBe(true);
	});

	test.each([
		[
			"issuer mismatch",
			{ issuer: "https://other.example/realms/x" },
			"oidc.issuer",
		],
		["no S256", { code_challenge_methods_supported: ["plain"] }, "oidc.pkce"],
		["no code flow", { grant_types_supported: ["password"] }, "oidc.code-flow"],
	])("fails on %s", async (_name, over, id) => {
		const report = await preflightOidcIdentity({
			...base,
			fetchImplementation: keycloak(over),
		});
		expect(report.ok).toBe(false);
		expect(report.checks.find((c) => c.id === id)?.status).toBe("failed");
	});

	test("fails on an empty key set and on an unregistered redirect", async () => {
		const report = await preflightOidcIdentity({
			...base,
			registeredRedirectUris: ["https://elsewhere.example/login"],
			fetchImplementation: keycloak({}, []),
		});
		expect(
			report.checks.filter((c) => c.status === "failed").map((c) => c.id),
		).toEqual(["oidc.jwks", "oidc.redirect"]);
	});

	test("refuses a plain-HTTP issuer", async () => {
		await expect(
			preflightOidcIdentity({
				...base,
				issuer: "http://id.example.eu/realms/t",
			}),
		).rejects.toThrow("HTTPS");
	});
});
