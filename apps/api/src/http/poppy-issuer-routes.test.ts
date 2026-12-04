import { POPPY_SCOPES } from "@tedix/api-contract/schemas/personal-agent-session";
import {
	createPersonalAgentClient,
	generatePersonalAgentSigningKey,
	SIMULATED_PERSONAL_AGENT_IDENTITIES,
} from "@tedix/auth/personal-agent-client";
import { derivePkceS256Challenge } from "@tedix/auth/oauth-cimd-state";
import {
	mintPersonalAgentAuthorizationCode,
	verifyPersonalAgentAccessToken,
} from "@tedix/auth/personal-agent-issuer";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { coreDb } from "@tedix/db/core-store/scope";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { Hono } from "hono";
import { expect, it, vi } from "vite-plus/test";
import { registerPoppyIssuerRoutes } from "./poppy-issuer-routes";
import { personalAgentConversation } from "../services/personal-agent-conversation";
import { personalAgentInterfaces } from "../services/personal-agent-interfaces";
import { verifySignedOutPersonalAgentSession } from "../services/personal-agent-session";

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

it("exchanges a code once, enforces resource, tenant and scope boundaries, and rotates and revokes refresh grants", async () => {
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
						interfaces: { excludedTasks: [], feedback: true },
						companyAgent: {
							tediId: "00000000-0000-4000-8000-000000000001",
							description: "Example agent",
							publicInstructions: "Help visitors.",
						},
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
			revocation_endpoint: string;
		}>();
		expect(issuerMetadata).toMatchObject({
			issuer,
			protected_resources: [company, resource],
			client_id_metadata_document_supported: true,
			token_endpoint: `${issuer}/token`,
			grant_types_supported: ["authorization_code", "refresh_token"],
			revocation_endpoint: `${issuer}/revoke`,
			scopes_supported: Object.values(POPPY_SCOPES),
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
		const client = createPersonalAgentClient({
			clientId,
			jwksUri,
			signingKey: { ...publishedKey, d },
		});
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
			if (url === jwksUri) return Response.json(await client.jwks());
			throw new Error(`Unexpected document URL: ${url}`);
		});
		vi.stubGlobal("fetch", fetch);

		const config = { issuer, resources: [company, resource] } as const;
		const makeCode = async () =>
			mintPersonalAgentAuthorizationCode(secret, config, {
				subject: "fictional-member",
				clientId,
				redirectUri,
				codeChallenge: await derivePkceS256Challenge(verifier),
				scope: POPPY_SCOPES.mcp,
				resources: [resource],
			});
		const code = await makeCode();
		async function postOAuth(
			fields: Record<string, string>,
			jti: string,
			subject = clientId,
			audience = issuer,
			url = issuerMetadata.token_endpoint,
		) {
			const second = Math.floor(Date.now() / 1000);
			const encoder = new TextEncoder();
			const claims = {
				iss: subject,
				sub: subject,
				aud: audience,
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
				url,
				{
					method: "POST",
					body: new URLSearchParams({
						...fields,
						client_id: subject,
						client_assertion: `${jwt}.${base64Url(new Uint8Array(signature))}`,
						client_assertion_type:
							"urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
					}),
				},
				env,
			);
		}
		const tokenRequest = (
			target: string,
			jti: string,
			subject = clientId,
			authorizationCode = code,
		) =>
			postOAuth(
				{
					grant_type: "authorization_code",
					code: authorizationCode,
					redirect_uri: redirectUri,
					code_verifier: verifier,
					resource: target,
				},
				jti,
				subject,
			);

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
		const { access_token, refresh_token } = await success.json<{
			access_token: string;
			refresh_token: string;
		}>();
		expect(await tokens.find((result) => !result.ok)!.json()).toEqual({
			error: "invalid_grant",
		});
		await expect(
			verifyPersonalAgentAccessToken(secret, config, {
				token: access_token,
				clientId,
				resource,
			}),
		).resolves.toEqual({
			subject: "fictional-member",
			clientId,
			scope: POPPY_SCOPES.mcp,
		});
		await expect(
			verifyPersonalAgentAccessToken(secret, config, {
				token: access_token,
				clientId,
				resource: company,
			}),
		).rejects.toThrow();

		const refresh = (
			token: string,
			jti: string,
			fields: Record<string, string> = {},
			audience = issuer,
		) =>
			postOAuth(
				{ grant_type: "refresh_token", refresh_token: token, ...fields },
				jti,
				clientId,
				audience,
				`${audience}/token`,
			);
		expect(
			await (
				await refresh(refresh_token, "retarget", { resource: company })
			).json(),
		).toEqual({ error: "invalid_target" });
		expect(
			await (
				await refresh(refresh_token, "escalate", {
					scope: POPPY_SCOPES.writeConversation,
				})
			).json(),
		).toEqual({ error: "invalid_scope" });
		const otherIssuer = `${origin}/poppy/issuer/org-other`;
		expect(
			await (
				await refresh(refresh_token, "other-tenant", {}, otherIssuer)
			).json(),
		).toEqual({ error: "invalid_grant" });
		const rotated = await Promise.all([
			refresh(refresh_token, "rotation"),
			refresh(refresh_token, "reuse"),
		]);
		expect(rotated.map((result) => result.status).sort()).toEqual([200, 400]);
		const replacement = await rotated
			.find((result) => result.ok)!
			.json<{ access_token: string; refresh_token: string }>();
		await expect(
			verifyPersonalAgentAccessToken(secret, config, {
				token: replacement.access_token,
				clientId,
				resource,
			}),
		).resolves.toEqual({
			subject: "fictional-member",
			clientId,
			scope: POPPY_SCOPES.mcp,
		});
		expect(
			await (await refresh(replacement.refresh_token, "family-revoked")).json(),
		).toEqual({ error: "invalid_grant" });

		const secondGrant = await (
			await tokenRequest(resource, "fresh-sign-in", clientId, await makeCode())
		).json<{ refresh_token: string }>();
		const revoke = (jti: string) =>
			postOAuth(
				{ token: secondGrant.refresh_token, token_type_hint: "refresh_token" },
				jti,
				clientId,
				issuer,
				issuerMetadata.revocation_endpoint,
			);
		expect((await revoke("revoke")).status).toBe(200);
		expect((await revoke("revoke-again")).status).toBe(200);
		expect(
			await (
				await refresh(secondGrant.refresh_token, "after-revocation")
			).json(),
		).toEqual({ error: "invalid_grant" });
		expect(fetch).toHaveBeenCalledTimes(2);

		// Configure the same resource in both tenants so only the issuer boundary
		// can reject the second call. The same client is valid in both tenants.
		sqlite
			.prepare(
				"UPDATE organizations SET metadata = json_set(metadata, '$.personalAgentProtocol.mcpUrl', ?) WHERE id = 'org-other'",
			)
			.run(resource);
		const insertApp = sqlite.prepare(
			"INSERT INTO apps (id, organization_id, name, slug, visibility, metadata) VALUES (?, ?, ?, ?, 'public', ?)",
		);
		for (const organization of ["company", "other"])
			insertApp.run(
				`app-${organization}`,
				`org-${organization}`,
				organization,
				organization,
				JSON.stringify({ mcpConfig: { authMode: "public" } }),
			);
		const db = coreDb(env);
		async function signedRequest(
			path: string,
			method: "GET" | "POST",
			organization = "company",
		) {
			const url = `${resource}${path}`;
			const proof = await client.sessionHeaders({
				url,
				method,
				accessToken: access_token,
				audience: `${origin}/poppy/issuer/org-${organization}`,
				identity: SIMULATED_PERSONAL_AGENT_IDENTITIES[0]!,
			});
			return {
				url,
				method,
				accessToken: access_token,
				organizationId: `org-${organization}`,
				appId: `app-${organization}`,
				sessionToken: proof["Poppy-Session"]!,
				version: proof["Poppy-Version"]!,
			};
		}
		expect(
			await verifySignedOutPersonalAgentSession(
				db,
				await signedRequest("", "POST"),
				env,
			),
		).toMatchObject({ status: "accepted" });
		expect(
			await verifySignedOutPersonalAgentSession(
				db,
				await signedRequest("", "POST", "other"),
				env,
			),
		).toEqual({ status: "invalid_token" });
		const tasks = await signedRequest("/poppy/tasks", "GET");
		expect(await personalAgentInterfaces(db, env, tasks)).toMatchObject({
			status: "insufficient_scope",
		});
		expect(
			await personalAgentInterfaces(db, env, {
				...(await signedRequest("/poppy/feedback", "POST")),
				report: { task: "Example", description: "Test feedback" },
			}),
		).toMatchObject({ status: "insufficient_scope" });
		expect(
			await personalAgentConversation(
				db,
				env,
				await signedRequest("/poppy/conversations", "POST"),
			),
		).toEqual({ httpStatus: 403, body: { error: "insufficient_scope" } });
	} finally {
		vi.unstubAllGlobals();
		sqlite.close();
	}
});
