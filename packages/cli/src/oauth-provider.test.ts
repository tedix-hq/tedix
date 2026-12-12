import * as credentialLocks from "./credential-lock";
import { isolateRenewalTests } from "./renewal-test-env";
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	readWorkspaceCredentials,
	writeWorkspaceCredentials,
} from "./credential-store";
import {
	beginSdkOAuthLogin,
	TEDIX_OAUTH_CLIENT_ID,
	WorkspaceOAuthProvider,
} from "./oauth-provider";
import { refreshStoredSession } from "./stored-session-renewal";

isolateRenewalTests();

const jwt = (claims: object) =>
	`header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;

const MCP_URL = "https://acme-unified.mcp.tedix.dev/mcp";
const RESOURCE_METADATA =
	"https://acme-unified.mcp.tedix.dev/.well-known/oauth-protected-resource/mcp";
const ISSUER = "https://auth.example.com/tenant";

function oauthFetch(accessToken = jwt({ sub: "user-1", dct: "org_acme" })) {
	return async (input: string | URL | Request): Promise<Response> => {
		const url = String(input);
		if (url === RESOURCE_METADATA)
			return Response.json({
				resource: MCP_URL,
				authorization_servers: [ISSUER],
				scopes_supported: ["mcp:apps.read", "mcp:apps.write", "mcp:apps.admin"],
			});
		if (url.includes(".well-known/oauth-authorization-server"))
			return Response.json({
				issuer: ISSUER,
				authorization_endpoint: `${ISSUER}/authorize`,
				token_endpoint: `${ISSUER}/token`,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: ["none"],
			});
		if (url === `${ISSUER}/token`)
			return Response.json({
				access_token: accessToken,
				token_type: "Bearer",
				scope: "mcp:apps.read",
			});
		throw new Error(`Unexpected test request ${url}`);
	};
}

describe("WorkspaceOAuthProvider", () => {
	test("automatic authorization validates tenant before replacing stored credentials", async () => {
		const previous = process.env.TEDIX_CONFIG_DIR;
		process.env.TEDIX_CONFIG_DIR = mkdtempSync(
			join(tmpdir(), "tedix-tenant-write-"),
		);
		try {
			const initial = new WorkspaceOAuthProvider({
				mcpUrl: MCP_URL,
				tenant: "org_acme",
				staticClientId: TEDIX_OAUTH_CLIENT_ID,
				captureCallback: async () => new URLSearchParams({ code: "code" }),
			});
			await beginSdkOAuthLogin(initial, MCP_URL, {
				fetchFn: oauthFetch(),
				commit: (credential) => writeWorkspaceCredentials("tenant", credential),
			});
			const before = readWorkspaceCredentials("tenant");
			const provider = new WorkspaceOAuthProvider({
				mcpUrl: MCP_URL,
				workspace: "tenant",
				persist: true,
				captureCallback: async () => new URLSearchParams({ code: "code" }),
			});
			await expect(
				provider.authorizeInteractive({
					serverUrl: MCP_URL,
					forceReauthorization: true,
					fetchFn: oauthFetch(jwt({ sub: "user-1", dct: "org_other" })),
				}),
			).rejects.toThrow("requested org_acme");
			expect(readWorkspaceCredentials("tenant")).toEqual(before);
			expect(provider.tokens()?.access_token).toBe(
				before?.oauthTokens?.access_token,
			);
		} finally {
			if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
			else process.env.TEDIX_CONFIG_DIR = previous;
		}
	});
});

describe("proactive session refresh", () => {
	const NOW = 1_800_000_000;

	test("rejects a refresh response that widens the saved grant", async () => {
		const provider = new WorkspaceOAuthProvider({
			mcpUrl: MCP_URL,
			credential: {
				loginId: "user-1",

				accessTokenExpiresAtSeconds: NOW - 1,

				oauthTokens: {
					access_token: "stale-access-token",
					refresh_token: "refresh-token",
					scope: "mcp:apps.read",
					token_type: "Bearer",
				},
				oauthClientInformation: { client_id: "client-1" },
				oauthDiscoveryState: {
					authorizationServerUrl: "https://auth.example.test",
				},
			},
		});
		const fetchFn = (async (input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes("/.well-known/")) {
				return new Response(
					JSON.stringify({
						issuer: "https://auth.example.test",
						token_endpoint: "https://auth.example.test/token",
						response_types_supported: ["code"],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({
					access_token: "over-scoped-access-token",
					refresh_token: "rotated-refresh-token",
					scope: "mcp:apps.read platform:admin",
					token_type: "Bearer",
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as unknown as NonNullable<
			Parameters<typeof refreshStoredSession>[1]
		>["fetchFn"];

		expect(
			await refreshStoredSession(provider, {
				fetchFn,
				isDarkWake: () => false,
			}),
		).toBe("scope-expanded");
		expect(provider.tokens()?.access_token).toBe("stale-access-token");
		expect(provider.tokens()?.refresh_token).toBe("refresh-token");
	});

	test("lock timeout fails closed and diagnostics never include raw provider errors", async () => {
		const previous = process.env.TEDIX_DEBUG;
		process.env.TEDIX_DEBUG = "1";
		const lock = spyOn(
			credentialLocks,
			"acquireCredentialLock",
		).mockResolvedValue(null);
		const log = spyOn(console, "error").mockImplementation(() => {});
		let fetched = false;
		try {
			const result = await refreshStoredSession(
				new WorkspaceOAuthProvider({ mcpUrl: MCP_URL }),
				{
					workspace: "busy",
					fetchFn: async () => {
						fetched = true;
						throw new Error("secret-token");
					},
				},
			);
			expect(result).toBe("failed");
			expect(fetched).toBe(false);
			const diagnostic = JSON.parse(String(log.mock.calls[0]?.[1]));
			expect(diagnostic).toMatchObject({
				pid: process.pid,
				workspace: "busy",
				result: "failed",
			});
			expect(typeof diagnostic.lockWaitMs).toBe("number");
			expect(typeof diagnostic.version).toBe("string");
			expect(JSON.stringify(log.mock.calls)).not.toContain("secret-token");
		} finally {
			lock.mockRestore();
			log.mockRestore();
			if (previous === undefined) delete process.env.TEDIX_DEBUG;
			else process.env.TEDIX_DEBUG = previous;
		}
	});
});
