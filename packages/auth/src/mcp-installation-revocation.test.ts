import { describe, expect, it } from "vite-plus/test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
	McpRevocationProofError,
	verifyMcpRevocationProof,
} from "./mcp-installation-revocation";

describe("installation revocation proof", () => {
	it("accepts an expired signed installation proof but rejects forged authority", async () => {
		const { privateKey, publicKey } = await generateKeyPair("RS256");
		const issuer = "https://api.descope.com/v1/apps/agentic/project/server";
		const audience = "https://connect.example.test/mcp";
		const revision = "00000000-0000-4000-8000-000000000001";
		const sign = (claims: Record<string, unknown> = {}, key = privateKey) =>
			new SignJWT({
				iss: issuer,
				aud: audience,
				sub: "user",
				iat: 1,
				exp: 2,
				token_type: "access_token",
				azp: "shared-client",
				dci: "shared-consent",
				tedixConsentRevision: revision,
				...claims,
			})
				.setProtectedHeader({ alg: "RS256", kid: "fixture" })
				.sign(key);
		const keys = {
			keys: [{ ...(await exportJWK(publicKey)), kid: "fixture" }],
		};
		const fetcher = (async (url: string | URL | Request) => {
			if (String(url).endsWith("/.well-known/openid-configuration"))
				return Response.json({
					issuer,
					jwks_uri: "https://api.descope.com/keys",
					revocation_endpoint: "https://api.descope.com/revoke",
				});
			expect(String(url)).toBe("https://api.descope.com/keys");
			return Response.json(keys);
		}) as typeof fetch;
		const env = {
			DESCOPE_PROJECT_ID: "project",
			DESCOPE_BASE_URL: "https://auth.example.test",
		};
		const refresh = await sign({ token_type: "refresh_token" });
		const verify = (accessToken: string, refreshToken = refresh) =>
			verifyMcpRevocationProof(
				env,
				{
					accessToken,
					refreshToken,
					resourceUrl: audience,
					mcpServerId: "server",
				},
				fetcher,
			);
		await expect(verify(await sign())).resolves.toMatchObject({
			descopeUserId: "user",
			clientId: "shared-client",
			revision,
		});
		await expect(
			verify(await sign({ aud: "https://another.example/mcp" })),
		).rejects.toBeInstanceOf(McpRevocationProofError);
		const foreignKey = (await generateKeyPair("RS256")).privateKey;
		await expect(verify(await sign({}, foreignKey))).rejects.toBeInstanceOf(
			McpRevocationProofError,
		);
		const repeat = await sign({ tedixConsentRevision: undefined });
		const repeatRefreshClaims = {
			token_type: "refresh_token",
			tedixConsentRevision: undefined,
		};
		await expect(
			verify(repeat, await sign(repeatRefreshClaims)),
		).resolves.toMatchObject({
			descopeUserId: "user",
			clientId: "shared-client",
			accessTokenDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
			expiresAt: 2,
		});
		for (const mismatch of [
			{ sub: "another-user" },
			{ azp: "another-client" },
			{ dci: "another-consent" },
			{ aud: "https://another.example/mcp" },
			{ iat: 2 },
			{ token_type: "access_token" },
			{ tedixConsentRevision: revision },
		]) {
			await expect(
				verify(repeat, await sign({ ...repeatRefreshClaims, ...mismatch })),
			).rejects.toBeInstanceOf(McpRevocationProofError);
		}
		await expect(
			verify(repeat, await sign(repeatRefreshClaims, foreignKey)),
		).rejects.toBeInstanceOf(McpRevocationProofError);
		await expect(verify("not-a-jwt")).rejects.toBeInstanceOf(
			McpRevocationProofError,
		);
		await expect(
			verifyMcpRevocationProof(
				env,
				{
					accessToken: await sign(),
					refreshToken: refresh,
					resourceUrl: audience,
					mcpServerId: "server",
				},
				(async () =>
					new Response(null, { status: 502 })) as unknown as typeof fetch,
			),
		).rejects.not.toBeInstanceOf(McpRevocationProofError);
	});
});
