import { describe, expect, test } from "bun:test";
import { type WorkspaceCredential } from "./credential-store";
import { TEDIX_OAUTH_CLIENT_ID } from "./oauth-provider";
import { revokeWorkspaceGrant } from "./oauth-revoke";

const ISSUER = "https://auth.example.test/v1/apps/agentic/P1/RS1";
const REVOKE = "https://auth.example.test/oauth2/v1/apps/P1/revoke";

function credential(
	overrides: Partial<WorkspaceCredential> = {},
	revocationEndpoint: string | null = REVOKE,
): WorkspaceCredential {
	return {
		loginId: "user",
		oauthTokens: {
			access_token: "access",
			refresh_token: "refresh-1",
			token_type: "Bearer",
		},
		oauthClientInformation: { client_id: TEDIX_OAUTH_CLIENT_ID },
		oauthDiscoveryState: {
			authorizationServerUrl: ISSUER,
			authorizationServerMetadata: {
				issuer: ISSUER,
				authorization_endpoint: `${ISSUER}/authorize`,
				token_endpoint: `${ISSUER}/token`,
				response_types_supported: ["code"],
				...(revocationEndpoint
					? { revocation_endpoint: revocationEndpoint }
					: {}),
			},
		},
		...overrides,
	};
}

describe("revokeWorkspaceGrant", () => {
	test("does not forward the refresh token through redirects or accept a queued response", async () => {
		for (const status of [202, 307]) {
			expect(
				await revokeWorkspaceGrant(credential(), {
					fetchFn: async (_input, init) => {
						expect(init?.redirect).toBe("error");
						return new Response(null, { status });
					},
				}),
			).toBe("failed");
		}
	});
});
