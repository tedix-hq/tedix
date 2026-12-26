import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { exchangeCimdAuthorizationCode } from "./connection-token-uploads.ts";
import { fetchConnectionToken } from "./connections.ts";
import {
	fetchNamedTenantConnectionToken,
	fetchPersonalConnectionToken,
} from "./named-connection-tokens.ts";
import { fetchConnectionTokenByScopes } from "./connection-token-scopes.ts";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("native Descope personal account selection", () => {
	it("never serves a named grant as the legacy default account", async () => {
		const response = {
			ok: true,
			data: {
				id: "named",
				accessToken: "opaque",
				externalIdentifier: "tedix_11111111-1111-4111-8111-111111111111",
				scopes: ["Mail.Read"],
			},
		};
		const client = {
			management: {
				outboundApplication: {
					fetchToken: vi.fn(async () => response),
					fetchTokenByScopes: vi.fn(async () => response),
				},
			},
		} as unknown as Parameters<typeof fetchConnectionToken>[0];
		expect(await fetchConnectionToken(client, "provider", "user")).toBeNull();
		expect(
			await fetchConnectionTokenByScopes(client, "provider", "user", [
				"Mail.Read",
			]),
		).toBeNull();
	});
	const env = {
		DESCOPE_PROJECT_ID: "project",
		DESCOPE_MANAGEMENT_KEY: "management-key",
		DESCOPE_BASE_URL: "https://descope.example.com",
	};
	const selection = {
		appId: "provider",
		userId: "user",
		externalIdentifier: "slot-a",
	};
	const grant = {
		id: "token-a",
		...selection,
		accessToken: "secret",
		scopes: ["Calendars.Read"],
		tokenSub: "microsoft-account-a",
	};

	it("rejects insufficient scopes in the selected grant", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			jsonResponse({ token: grant }),
		);
		expect(
			await fetchPersonalConnectionToken(env, {
				...selection,
				scopes: ["Mail.Read"],
			}),
		).toBeNull();
	});

	it("uses the activated sign-in when an older one has exactly the requested scopes", async () => {
		const current = {
			...grant,
			id: "token-b",
			scopes: ["Calendars.Read", "email"],
		};
		vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
			jsonResponse({
				token: String(url).endsWith("/latest") ? current : grant,
			}),
		);
		const request = { ...selection, scopes: ["Calendars.Read"] };
		expect(
			await fetchPersonalConnectionToken(env, {
				...request,
				activatedTokenIds: ["token-b"],
			}),
		).toMatchObject({ id: "token-b" });
		expect(
			await fetchPersonalConnectionToken(env, {
				...request,
				activatedTokenIds: ["token-c"],
			}),
		).toBeNull();
	});

	it("distinguishes a missing tenant grant from a redacted credential failure", async () => {
		const tenantSelection = {
			appId: "provider",
			tenantId: "tenant",
			externalIdentifier: "slot-a",
		};
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(jsonResponse({ errorCode: "E151103" }, 401))
			.mockResolvedValueOnce(
				jsonResponse(
					{ errorCode: "E011003", message: "secret-refresh-token" },
					401,
				),
			);
		expect(
			await fetchNamedTenantConnectionToken(env, tenantSelection),
		).toBeNull();
		await expect(
			fetchNamedTenantConnectionToken(env, tenantSelection),
		).rejects.toMatchObject({
			status: 401,
			message: expect.not.stringContaining("secret-refresh-token"),
		});
	});
});

describe("CIMD authorization-code exchange", () => {
	it("binds PKCE, client, redirect, and RFC 8707 resource", async () => {
		let requestBody = "";
		const result = await exchangeCimdAuthorizationCode(
			{
				tokenUrl: "https://auth.example.com/token",
				code: "authorization-code",
				codeVerifier: "v".repeat(43),
				resource: "https://mcp.example.com/mcp",
				redirectUri: "https://api.tedix.dev/oauth/mcp/callback",
				clientId:
					"https://api.tedix.dev/.well-known/oauth-client/tedix-mcp.json",
			},
			async (_input, init) => {
				requestBody = String(init?.body);
				return jsonResponse({
					access_token: "access-secret",
					refresh_token: "refresh-secret",
					expires_in: 3600,
					token_type: "Bearer",
					scope: "mcp:tools profile",
				});
			},
		);

		expect(Object.fromEntries(new URLSearchParams(requestBody))).toEqual({
			grant_type: "authorization_code",
			code: "authorization-code",
			code_verifier: "v".repeat(43),
			resource: "https://mcp.example.com/mcp",
			redirect_uri: "https://api.tedix.dev/oauth/mcp/callback",
			client_id:
				"https://api.tedix.dev/.well-known/oauth-client/tedix-mcp.json",
		});
		expect(result).toMatchObject({
			accessToken: "access-secret",
			refreshToken: "refresh-secret",
			accessTokenType: "Bearer",
			scopes: ["mcp:tools", "profile"],
		});
	});

	it("never forwards the authorization code through a redirect", async () => {
		const status = 307;
		const fetchFn = vi.fn(
			async (_input: string, _init?: RequestInit) =>
				new Response(null, {
					status,
					headers: { Location: "https://other.example.com/token" },
				}),
		);
		await expect(
			exchangeCimdAuthorizationCode(
				{
					tokenUrl: "https://auth.example.com/token",
					code: "authorization-code",
					codeVerifier: "v".repeat(43),
					resource: "https://mcp.example.com/mcp",
					redirectUri: "https://api.tedix.dev/oauth/mcp/callback",
					clientId: "client",
				},
				fetchFn,
			),
		).rejects.toThrow();
		expect(fetchFn).toHaveBeenCalledOnce();
		expect(fetchFn.mock.calls[0]?.[1]?.redirect).toBe("manual");
	});
});

describe("fetchConnectionTokenByScopes scope coverage", () => {
	function clientWithFallbackScopes(grantedScopes: string[]) {
		const fetchTokenByScopes = vi
			.fn()
			.mockResolvedValue({ ok: false, code: 404 });
		const fetchToken = vi.fn().mockResolvedValue({
			ok: true,
			data: {
				id: "tok_1",
				accessToken: "ya29.token",
				accessTokenExpiry: 0,
				scopes: grantedScopes,
			},
		});
		return {
			client: {
				management: { outboundApplication: { fetchTokenByScopes, fetchToken } },
			} as unknown as Parameters<typeof fetchConnectionTokenByScopes>[0],
			fetchTokenByScopes,
		};
	}

	it("accepts Google's URL spelling of the profile scope and rejects a grant without it", async () => {
		const profileUrl = "https://www.googleapis.com/auth/userinfo.profile";
		const lookup = (granted: string[]) =>
			fetchConnectionTokenByScopes(
				clientWithFallbackScopes(granted).client,
				"google-gmail",
				"user_1",
				["openid", "profile", profileUrl],
			);

		expect(await lookup(["openid", profileUrl])).toMatchObject({ id: "tok_1" });
		expect(await lookup(["openid", "profile"])).toMatchObject({ id: "tok_1" });
		expect(await lookup(["openid", "email"])).toBeNull();
	});

	it("does not accept a narrower .readonly grant for a required write scope", async () => {
		const { client } = clientWithFallbackScopes([
			"https://www.googleapis.com/auth/documents.readonly",
		]);

		const token = await fetchConnectionTokenByScopes(
			client,
			"google-docs",
			"user_1",
			["https://www.googleapis.com/auth/documents"],
		);

		expect(token).toBeNull();
	});
});
