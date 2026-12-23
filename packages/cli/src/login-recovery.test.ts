import { expect, test } from "bun:test";
import { isolateRenewalTests } from "./renewal-test-env";
import { resolveStoredLoginAuth } from "./auth-resolve";
import {
	readWorkspaceCredentials,
	writeWorkspaceCredentials,
} from "./credential-store";

isolateRenewalTests();

test("an uncertain login can reuse confirmed access only until expiry and never enables refresh", async () => {
	const credential = {
		loginId: "fixture-owner",
		mcpUrl: "https://fixture.example/mcp",
		org: "org_fixture",
		oauthRefreshPending: true,
		accessTokenExpiresAtSeconds: Math.floor(Date.now() / 1000) + 80,
		oauthTokens: {
			access_token: "fixture-access",
			refresh_token: "fixture-refresh",
			token_type: "Bearer",
		},
	};
	writeWorkspaceCredentials("fixture", credential);
	let probes = 0;
	for (let n = 0; n < 2; n++) {
		const result = await resolveStoredLoginAuth("fixture", {
			verifyAccess: async () => {
				probes++;
				return "usable";
			},
		});
		expect(result.auth?.headers).toEqual({
			Authorization: "Bearer fixture-access",
		});
		expect(result.auth?.oauthProvider).toBeUndefined();
	}
	expect(probes).toBe(1);
	expect(readWorkspaceCredentials("fixture")?.oauthRefreshPending).toBe(true);

	writeWorkspaceCredentials("fixture", {
		...credential,
		accessTokenExpiresAtSeconds: Math.floor(Date.now() / 1000) - 1,
	});
	const result = await resolveStoredLoginAuth("fixture", {
		verifyAccess: async () => {
			throw new Error("expired access must not be probed");
		},
	});
	expect(result.auth).toBeNull();
	expect(readWorkspaceCredentials("fixture")?.oauthRefreshPending).toBe(true);
});
