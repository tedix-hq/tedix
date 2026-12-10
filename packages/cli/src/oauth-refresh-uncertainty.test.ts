import { expect, test } from "bun:test";
import { isolateRenewalTests } from "./renewal-test-env";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceOAuthProvider } from "./oauth-provider";
import {
	readWorkspaceCredentials,
	writeWorkspaceCredentials,
	type WorkspaceCredential,
} from "./credential-store";

isolateRenewalTests();

test("a stale metadata save cannot restore a superseded refresh token", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-stale-provider-"));
	const previous = process.env.TEDIX_CONFIG_DIR;
	process.env.TEDIX_CONFIG_DIR = dir;
	try {
		const credential: WorkspaceCredential = {
			loginId: "fixture-user",
			oauthTokens: {
				access_token: "old-access",
				refresh_token: "old-refresh",
				token_type: "Bearer",
			},
		};
		writeWorkspaceCredentials("fixture", credential);
		const provider = new WorkspaceOAuthProvider({
			mcpUrl: "https://fixture.example/mcp",
			workspace: "fixture",
			credential,
			persist: true,
		});
		const fresh = {
			...credential,
			oauthTokens: {
				...credential.oauthTokens!,
				access_token: "new-access",
				refresh_token: "new-refresh",
			},
		};
		writeWorkspaceCredentials("fixture", fresh);
		await expect(
			provider.saveClientInformation({ client_id: "fixture-client" }),
		).rejects.toThrow("Credentials changed");
		expect(readWorkspaceCredentials("fixture")?.oauthTokens).toEqual(
			fresh.oauthTokens,
		);
	} finally {
		if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});
