import { describe, expect, it } from "vite-plus/test";
import {
	cloudflareAccessPrincipalIdentity,
	descopeServiceIdentity,
	descopeUserIdentity,
} from "./principal-identity";

describe("provider-neutral principal identity", () => {
	it("fails closed on absent subjects", () => {
		expect(() =>
			descopeUserIdentity({ iss: "https://issuer", sub: undefined }),
		).toThrow(/missing sub/);
		expect(() =>
			descopeServiceIdentity({
				iss: "https://issuer",
				client_id: undefined,
			}),
		).toThrow(/missing client_id/);
	});

	it("keeps Access service tokens distinct from workforce users", async () => {
		await expect(
			cloudflareAccessPrincipalIdentity(
				{
					aud: "access-app-aud",
					getIdentity: async () => ({
						account_id: "cf-account",
						service_token_id: "service-token",
					}),
				},
				{
					expectedAccountId: "cf-account",
					expectedAudience: "access-app-aud",
					issuer: "https://tedix.cloudflareaccess.com",
				},
			),
		).resolves.toMatchObject({ subject: "service-token:service-token" });
	});
});
