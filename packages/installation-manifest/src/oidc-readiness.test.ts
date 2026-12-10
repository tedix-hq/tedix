import { describe, expect, test } from "bun:test";
import { preflightOidcIdentity } from "./oidc-readiness";

describe("OIDC (Keycloak) identity readiness", () => {
	test("refuses a plain-HTTP issuer", async () => {
		await expect(
			preflightOidcIdentity({
				issuer: "http://id.example.eu/realms/t",
				osUrl: "https://os.example.eu",
			}),
		).rejects.toThrow("HTTPS");
	});
});
