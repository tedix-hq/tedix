import { generatePersonalAgentSigningKey } from "@tedix/auth/personal-agent-client";
import { derivePkceS256Challenge } from "@tedix/auth/oauth-cimd-state";
import {
	mintPersonalAgentAuthorizationCode,
	verifyPersonalAgentAccessToken,
} from "@tedix/auth/personal-agent-issuer";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { Hono } from "hono";
import { expect, it, vi } from "vite-plus/test";
import { registerPoppyIssuerRoutes } from "./poppy-issuer-routes";

const origin = "https://api.example.test";
const company = "https://company.example";
const resource = "https://services.company.example/mcp";
const issuer = `${origin}/poppy/issuer/org-company`;
const clientId = "https://agent.example/client.json";
const jwksUri = "https://agent.example/jwks.json";
const redirectUri = "https://agent.example/callback";
const verifier = "a".repeat(43);
const secret = "fictional-test-key";

function base64Url(input: Uint8Array): string {
	return btoa(String.fromCharCode(...input))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
}

it("serves tenant metadata and exchanges a URL client's code once for its approved resource", async () => {
	const sqlite = createMigratedSqlite();
	try {
		const insert = sqlite.prepare(
			"INSERT INTO organizations (id, name, slug, features, metadata) VALUES (?, ?, ?, ?, ?)",
		);
		for (const [name, domain, mcpUrl] of [
			["company", "Company.Example", resource],
			["other", "other.example", "https://services.other.example/mcp"],
		]) {
			insert.run(
				`org-${name}`,
				name,
				name,
				JSON.stringify({ os: true }),
				JSON.stringify({
					personalAgentProtocol: {
						domain,
						mcpUrl,
						description: "Test services",
					},
				}),
			);
		}
		const env = {
			API_URL: origin,
			API_RATE_LIMITER: { limit: async () => ({ success: true }) },
			DB: createD1Facade(sqlite),
			SECRETS_MASTER_KEY: secret,
		} as unknown as CloudflareEnv;
		const app = new Hono<{ Bindings: CloudflareEnv }>();
		registerPoppyIssuerRoutes(app);
		const metadata = `${origin}/.well-known/oauth-authorization-server/poppy/issuer`;
		const response = await app.request(`${metadata}/org-company`, {}, env);
		expect(response.status).toBe(200);
		const issuerMetadata = await response.json<{
			token_endpoint: string;
			grant_types_supported: [string];
		}>();
		expect(issuerMetadata).toMatchObject({
			issuer,
			protected_resources: [company, resource],
			client_id_metadata_document_supported: true,
			token_endpoint: `${issuer}/token`,
			grant_types_supported: ["authorization_code"],
			code_challenge_methods_supported: ["S256"],
			response_types_supported: [],
			token_endpoint_auth_signing_alg_values_supported: ["ES256", "PS384"],
		});
		expect(issuerMetadata).not.toHaveProperty("authorization_endpoint");
		expect(
			await (await app.request(`${metadata}/org-other`, {}, env)).json(),
		).toMatchObject({
			issuer: `${origin}/poppy/issuer/org-other`,
			protected_resources: [
				"https://other.example",
				"https://services.other.example/mcp",
			],
		});
		expect((await app.request(`${metadata}/missing`, {}, env)).status).toBe(
			404,
		);

		const { d, ...publishedKey } = await generatePersonalAgentSigningKey();
		const privateKey = await crypto.subtle.importKey(
			"jwk",
			{ ...publishedKey, d },
			{ name: "ECDSA", namedCurve: "P-256" },
			false,
			["sign"],
		);
		const fetch = vi.fn(async (url: string, init?: RequestInit) => {
			expect(init?.redirect).toBe("manual");
			if (url === clientId)
				return Response.json({ client_id: clientId, jwks_uri: jwksUri });
			if (url === jwksUri) return Response.json({ keys: [publishedKey] });
			throw new Error(`Unexpected document URL: ${url}`);
		});
		vi.stubGlobal("fetch", fetch);

		const config = { issuer, resources: [company, resource] } as const;
		const code = await mintPersonalAgentAuthorizationCode(secret, config, {
			subject: "fictional-member",
			clientId,
			redirectUri,
			codeChallenge: await derivePkceS256Challenge(verifier),
			scope: "orders:read",
			resources: [resource],
		});
		async function tokenRequest(
			target: string,
			jti: string,
			subject = clientId,
		) {
			const second = Math.floor(Date.now() / 1000);
			const encoder = new TextEncoder();
			const claims = {
				iss: subject,
				sub: subject,
				aud: issuer,
				iat: second,
				exp: second + 60,
				jti,
			};
			const jwt = [JSON.stringify({ alg: "ES256" }), JSON.stringify(claims)]
				.map((part) => base64Url(encoder.encode(part)))
				.join(".");
			const signature = await crypto.subtle.sign(
				{ name: "ECDSA", hash: "SHA-256" },
				privateKey,
				encoder.encode(jwt),
			);
			return app.request(
				issuerMetadata.token_endpoint,
				{
					method: "POST",
					body: new URLSearchParams({
						grant_type: issuerMetadata.grant_types_supported[0],
						client_id: subject,
						client_assertion: `${jwt}.${base64Url(new Uint8Array(signature))}`,
						client_assertion_type:
							"urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
						code,
						redirect_uri: redirectUri,
						code_verifier: verifier,
						resource: target,
					}),
				},
				env,
			);
		}

		const blocked = await tokenRequest(
			resource,
			"blocked",
			"https://127.0.0.1/client.json",
		);
		expect(await blocked.json()).toEqual({ error: "invalid_client" });
		expect(fetch).not.toHaveBeenCalled();
		const wrongTarget = await tokenRequest(company, "wrong-resource");
		expect(await wrongTarget.json()).toEqual({ error: "invalid_target" });
		const tokens = await Promise.all([
			tokenRequest(resource, "first"),
			tokenRequest(resource, "second"),
		]);
		expect(tokens.map((result) => result.status).sort()).toEqual([200, 400]);
		const success = tokens.find((result) => result.ok)!;
		expect(success.headers.get("cache-control")).toBe("no-store");
		const { access_token } = await success.json<{ access_token: string }>();
		expect(await tokens.find((result) => !result.ok)!.json()).toEqual({
			error: "invalid_grant",
		});
		await expect(
			verifyPersonalAgentAccessToken(secret, config, {
				token: access_token,
				clientId,
				resource,
			}),
		).resolves.toEqual({ subject: "fictional-member", scope: "orders:read" });
		await expect(
			verifyPersonalAgentAccessToken(secret, config, {
				token: access_token,
				clientId,
				resource: company,
			}),
		).rejects.toThrow();
		expect(fetch).toHaveBeenCalledTimes(2);
	} finally {
		vi.unstubAllGlobals();
		sqlite.close();
	}
});
