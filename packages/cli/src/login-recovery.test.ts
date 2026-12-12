import { expect, test } from "bun:test";
import { isolateRenewalTests } from "./renewal-test-env";
import { resolveStoredLoginAuth } from "./auth-resolve";
import {
	readWorkspaceCredentials,
	writeWorkspaceCredentials,
	type WorkspaceCredential,
} from "./credential-store";
import { renewStoredSession } from "./stored-session-renewal";
import { WorkspaceOAuthProvider } from "./oauth-provider";

isolateRenewalTests();

const login = (): WorkspaceCredential => ({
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
});

test("an uncertain login uses only a confirmed access token and keeps the refresh fence", async () => {
	const credential = login();
	writeWorkspaceCredentials("fixture", credential);
	const provider = new WorkspaceOAuthProvider({
		workspace: "fixture",
		mcpUrl: credential.mcpUrl!,
		credential,
	});
	expect(
		await renewStoredSession(provider, { command: ["must-not-spawn", []] }),
	).toBe("uncertain");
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
});

test("an uncertain login stops using its access token at expiry without replaying refresh", async () => {
	const credential = {
		...login(),
		accessTokenExpiresAtSeconds: Math.floor(Date.now() / 1000) - 1,
	};
	writeWorkspaceCredentials("fixture", credential);
	const result = await resolveStoredLoginAuth("fixture", {
		verifyAccess: async () => {
			throw new Error("expired access must not be probed");
		},
	});
	expect(result.auth).toBeNull();
	expect(result.loginError).toContain("tedix login --workspace fixture");
	expect(readWorkspaceCredentials("fixture")?.oauthRefreshPending).toBe(true);
});
