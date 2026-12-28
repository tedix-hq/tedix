import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { POPPY_SCOPES } from "@tedix/api-contract/schemas/personal-agent-session";
import {
	createPersonalAgentClient,
	generatePersonalAgentSigningKey,
} from "@tedix/auth/personal-agent-client";
import { SIMULATED_PERSONAL_AGENT_IDENTITIES } from "@tedix/auth/personal-agent-client-identity";
import { derivePkceS256Challenge } from "@tedix/auth/oauth-cimd-state";
import {
	issueInitialPersonalAgentTokens,
	verifyPersonalAgentAccessToken,
} from "@tedix/auth/personal-agent-issuer";
import { withCoreStore } from "@tedix/db/core-store/scope";
import {
	createIsolatedDatabase,
	testPostgresUrl,
} from "@tedix/db/test/test-postgres";
import { Hono } from "hono";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import { apiKeyContext, userContext } from "../rpc/test-context";
import { poppyAgentContractRouter } from "../rpc/routers/poppy-agent";
import { registerPoppyIssuerRoutes } from "./poppy-issuer-routes";
import { POPPY_DEVICE_GRANT } from "../services/poppy-issuer-config";
import { personalAgentConversation } from "../services/personal-agent-conversation";
import { personalAgentInterfaces } from "../services/personal-agent-interfaces";
import { verifySignedOutPersonalAgentSession } from "../services/personal-agent-session";

const origin = "https://api.example.test";
const osOrigin = "https://os.example.test";
const company = "https://company.example";
const resource = "https://services.company.example/mcp";
const scope = `${POPPY_SCOPES.mcp} orders:read`;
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

function issuerFixture(databaseUrl: string) {
	const env = {
		API_URL: origin,
		OS_URL: osOrigin,
		API_RATE_LIMITER: { limit: async () => ({ success: true }) },
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: databaseUrl,
		SECRETS_MASTER_KEY: secret,
	} as unknown as CloudflareEnv;
	const app = new Hono<{ Bindings: CloudflareEnv }>();
	// As the Worker does: each request opens its own core scope.
	app.use("*", (context, next) => withCoreStore(context.env, next));
	registerPoppyIssuerRoutes(app);
	const request = (url: string) => app.request(url, {}, env);
	const post = (
		url: string,
		assertion: string,
		fields: Record<string, string> = {},
	) =>
		app.request(
			url,
			{
				method: "POST",
				body: new URLSearchParams({
					...fields,
					client_assertion: assertion,
					client_assertion_type:
						"urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
				}),
			},
			env,
		);
	/** What the sign-in page asks before anyone is signed in. */
	const summary = async (fields: Record<string, string>) => {
		const response = await app.request(
			`${issuer}/request`,
			{ method: "POST", body: new URLSearchParams(fields) },
			env,
		);
		return response.ok ? response.json() : response.status;
	};
	return { env, request, post, summary };
}

it("returns a non-cacheable OAuth server_error when the issuer database fails", async () => {
	// A database without the core schema: every issuer read fails in Postgres.
	const empty = await createIsolatedDatabase(testPostgresUrl());
	onTestFinished(empty.drop);
	const { post } = issuerFixture(empty.url);
	const response = await post(`${issuer}/token`, "test-assertion");
	expect(response.status).toBe(500);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({ error: "server_error" });
});

it("returns a typed 503 when enabling a Poppy identity without an encryption key", async () => {
	const tediId = "00000000-0000-4000-8000-000000000001";
	const core = await migratedCoreFixture();
	await core.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-company', 'Company', 'company');
		INSERT INTO tedis (id, organization_id, name, slug)
		VALUES ('${tediId}', 'org-company', 'Example', 'example-agent');
	`);
	const env = {
		API_URL: origin,
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: core.url,
	} as CloudflareEnv;
	const handler = new RPCHandler({ poppyAgent: poppyAgentContractRouter });
	const { response } = await withCoreStore(env, () =>
		handler.handle(
			new Request(`${origin}/rpc/poppyAgent/setEnabled`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ json: { tediId, enabled: true } }),
			}),
			{
				prefix: "/rpc",
				context: apiKeyContext({
					env,
					organizationId: "org-company",
					scopes: ["tedis:write"],
				}),
			},
		),
	);
	expect(response?.status).toBe(503);
	expect(await response?.json()).toMatchObject({
		json: {
			code: "SERVICE_UNAVAILABLE",
			defined: true,
			message:
				"Poppy identity can't be enabled because the server is missing its encryption key.",
		},
	});
});

it("exchanges a code once, enforces resource, tenant and scope boundaries, and rotates and revokes refresh grants", async () => {
	const core = await migratedCoreFixture();
	const { env, request: get, post, summary } = issuerFixture(core.url);
	const sql = (text: string, params?: unknown[]) =>
		core.engine.query(text, params);
	const db = core.db;
	// Router calls get a core scope each, as an RPC request does.
	const interceptors = [
		({ next }: { next: () => Promise<unknown> }) => withCoreStore(env, next),
	];
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		for (const [name, domain, mcpUrl] of [
			["company", "Company.Example", resource],
			["other", "other.example", "https://services.other.example/mcp"],
		]) {
			await sql(
				"INSERT INTO organizations (id, name, slug, features, metadata) VALUES ($1, $2, $3, $4, $5)",
				[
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
							...(name === "company" && {
								companyAgent: {
									tediId: "00000000-0000-4000-8000-000000000001",
									description: "Example agent",
									publicInstructions: "Help visitors.",
								},
								directSignIn: {
									scopes: {
										[POPPY_SCOPES.mcp]: "Use public tools",
										"orders:read": "Read your orders",
									},
								},
							}),
						},
					}),
				],
			);
		}
		const metadata = `${origin}/.well-known/oauth-authorization-server/poppy/issuer`;
		const response = await get(`${metadata}/org-company`);
		expect(response.status).toBe(200);
		const issuerMetadata = await response.json<{
			authorization_endpoint: string;
			device_authorization_endpoint: string;
			token_endpoint: string;
			revocation_endpoint: string;
		}>();
		expect(issuerMetadata).toMatchObject({
			issuer,
			protected_resources: [company, resource],
			scopes_supported: scope.split(" "),
		});
		expect(await (await get(`${metadata}/org-other`)).json()).toMatchObject({
			issuer: `${origin}/poppy/issuer/org-other`,
			protected_resources: [
				"https://other.example",
				"https://services.other.example/mcp",
			],
			grant_types_supported: ["refresh_token"],
		});
		expect((await get(`${metadata}/missing`)).status).toBe(404);
		// Without Direct sign-in there is no device page.
		expect((await get(`${origin}/poppy/issuer/org-other/device`)).status).toBe(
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
		const rsa = await crypto.subtle.generateKey(
			{
				name: "RSA-PSS",
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: "SHA-384",
			},
			true,
			["sign", "verify"],
		);
		const rsaPublicKey = {
			...(await crypto.subtle.exportKey("jwk", rsa.publicKey)),
			alg: "PS384",
			kid: "rotated-rsa",
		};
		let publishedKeys = (await client.jwks()).keys;
		const fetch = vi.fn(async (url: string, init?: RequestInit) => {
			expect(init?.redirect).toBe("manual");
			if (url === clientId)
				return Response.json({
					client_id: clientId,
					jwks_uri: jwksUri,
					client_name: "Test Agent",
					redirect_uris: [redirectUri],
				});
			if (url === jwksUri) return Response.json({ keys: publishedKeys });
			throw new Error(`Unexpected document URL: ${url}`);
		});
		vi.stubGlobal("fetch", fetch);

		const config = { issuer, resources: [company, resource] } as const;
		await core.engine.exec(`
			INSERT INTO users (id, email) VALUES
				('fictional-member', 'member@example.test'),
				('other-member', 'other@example.test');
			INSERT INTO organization_members (id, organization_id, user_id, descope_user_id, email) VALUES
				('member-1', 'org-company', 'fictional-member', 'subject-1', 'member@example.test'),
				('member-2', 'org-company', 'other-member', 'subject-2', 'other@example.test');
		`);
		const browser = (
			userId = "fictional-member",
			sub = "subject-1",
			browserOrigin = osOrigin,
		) =>
			createRouterClient(poppyAgentContractRouter, {
				interceptors,
				context: userContext({
					env,
					db,
					organizationId: null,
					userId,
					sub,
					headers: { Origin: browserOrigin },
				}),
			});
		const authorizationUrl = new URL(issuerMetadata.authorization_endpoint);
		authorizationUrl.search = new URLSearchParams({
			response_type: "code",
			client_id: clientId,
			redirect_uri: redirectUri,
			code_challenge: await derivePkceS256Challenge(verifier),
			code_challenge_method: "S256",
			state: "agent-state",
			scope,
			prompt: "consent",
			resource,
		}).toString();
		const invalidCallback = new URL(authorizationUrl);
		invalidCallback.searchParams.set(
			"redirect_uri",
			"https://agent.example/unregistered",
		);
		expect((await get(invalidCallback.href)).status).toBe(400);

		async function openConsent() {
			const start = await get(authorizationUrl.href);
			expect(start.status).toBe(302);
			const consent = new URL(start.headers.get("location")!);
			expect(consent.origin + consent.pathname).toBe(
				`${osOrigin}/oauth/consent`,
			);
			return {
				organizationId: consent.searchParams.get("poppy_org")!,
				token: consent.searchParams.get("poppy_request")!,
			};
		}
		const request = await openConsent();
		const agentSummary = {
			organization: "company",
			clientName: "Test Agent",
			clientDomain: "agent.example",
		};
		expect(await summary({ request: request.token })).toEqual(agentSummary);
		expect(await summary({ request: "invented" })).toBe(404);
		const machine = createRouterClient(poppyAgentContractRouter, {
			interceptors,
			context: apiKeyContext({
				env,
				db,
				scopes: ["*"],
				headers: { Origin: osOrigin },
			}),
		});
		await expect(machine.previewConsent(request)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			browser("unaffiliated").previewConsent(request),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			browser().decideConsent({
				...request,
				approvedScopes: scope.split(" "),
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const preview = await browser().previewConsent(request);
		expect(preview).toMatchObject({
			...agentSummary,
			clientId,
			accessDays: 30,
			scopes: [
				{
					name: POPPY_SCOPES.mcp,
					hints: { irreversible: true, personalData: true },
				},
				{ name: "orders:read", description: "Read your orders", hints: null },
			],
		});
		const decision = {
			...request,
			token: preview.decisionToken,
			approvedScopes: scope.split(" "),
		};
		await expect(
			browser().decideConsent({
				...decision,
				approvedScopes: ["orders:read", POPPY_SCOPES.tasks],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			browser("other-member", "subject-2").decideConsent(decision),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			browser(
				"fictional-member",
				"subject-1",
				"https://other.example",
			).decideConsent(decision),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const approved = new URL(
			(await browser().decideConsent(decision)).redirect!,
		);
		expect(approved.origin + approved.pathname).toBe(redirectUri);
		expect(approved.searchParams.get("iss")).toBe(issuer);
		expect(approved.searchParams.get("state")).toBe("agent-state");
		await expect(browser().decideConsent(decision)).rejects.toMatchObject({
			code: "CONFLICT",
		});

		async function decideFreshConsent(approvedScopes: string[]) {
			const request = await openConsent();
			const { decisionToken } = await browser().previewConsent(request);
			return browser().decideConsent({
				...request,
				token: decisionToken,
				approvedScopes,
			});
		}
		const denial = await decideFreshConsent([]);
		expect(Object.fromEntries(new URL(denial.redirect!).searchParams)).toEqual({
			iss: issuer,
			state: "agent-state",
			error: "access_denied",
		});

		async function postOAuth(
			fields: Record<string, string>,
			jti: string,
			subject = clientId,
			audience = issuer,
			url = issuerMetadata.token_endpoint,
			alg = "ES256",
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
			const header = alg === "ES256" ? { alg } : { alg, kid: rsaPublicKey.kid };
			const jwt = [JSON.stringify(header), JSON.stringify(claims)]
				.map((part) => base64Url(encoder.encode(part)))
				.join(".");
			const signature = await crypto.subtle.sign(
				alg === "ES256"
					? { name: "ECDSA", hash: "SHA-256" }
					: { name: "RSA-PSS", saltLength: 48 },
				alg === "ES256" ? privateKey : rsa.privateKey,
				encoder.encode(jwt),
			);
			return post(url, `${jwt}.${base64Url(new Uint8Array(signature))}`, {
				...fields,
				client_id: subject,
			});
		}
		const tokenRequest = (
			target: string | null,
			jti: string,
			subject = clientId,
			authorizationCode = approved.searchParams.get("code")!,
			alg = "ES256",
		) =>
			postOAuth(
				{
					grant_type: "authorization_code",
					code: authorizationCode,
					redirect_uri: redirectUri,
					code_verifier: verifier,
					...(target !== null && { resource: target }),
				},
				jti,
				subject,
				issuer,
				issuerMetadata.token_endpoint,
				alg,
			);

		const documentFetches = fetch.mock.calls.length;
		const blocked = await tokenRequest(
			resource,
			"blocked",
			"https://127.0.0.1/client.json",
		);
		expect(await blocked.json()).toEqual({ error: "invalid_client" });
		expect(fetch).toHaveBeenCalledTimes(documentFetches);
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
		).resolves.toMatchObject({
			subject: "fictional-member",
			clientId,
			scope,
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
		async function expectOAuthError(request: Promise<Response>, error: string) {
			expect(await (await request).json()).toEqual({ error });
		}
		await expectOAuthError(
			refresh(refresh_token, "retarget", { resource: company }),
			"invalid_target",
		);
		await expectOAuthError(
			refresh(refresh_token, "escalate", {
				scope: POPPY_SCOPES.writeConversation,
			}),
			"invalid_scope",
		);
		const otherIssuer = `${origin}/poppy/issuer/org-other`;
		await expectOAuthError(
			refresh(refresh_token, "other-tenant", {}, otherIssuer),
			"invalid_grant",
		);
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
		).resolves.toMatchObject({
			subject: "fictional-member",
			clientId,
			scope,
		});
		await expectOAuthError(
			refresh(replacement.refresh_token, "family-revoked"),
			"invalid_grant",
		);

		const secondApproval = await decideFreshConsent(["orders:read"]);
		// Let the JWKS refresh cooldown pass while the original keys are still cached.
		vi.setSystemTime(Date.now() + 60_000);
		publishedKeys = [...publishedKeys, rsaPublicKey];
		const ps384 = await tokenRequest(
			resource,
			"ps384",
			clientId,
			new URL(secondApproval.redirect!).searchParams.get("code")!,
			"PS384",
		);
		expect(ps384.status).toBe(200);
		const secondGrant = await ps384.json<{
			access_token: string;
			refresh_token: string;
			scope: string;
		}>();
		// Two scopes requested, one approved: only that one is granted and named.
		expect(secondGrant.scope).toBe("orders:read");
		await expect(
			verifyPersonalAgentAccessToken(secret, config, {
				token: secondGrant.access_token,
				clientId,
				resource,
			}),
		).resolves.toMatchObject({ scope: "orders:read" });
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
		await expectOAuthError(
			refresh(secondGrant.refresh_token, "after-revocation"),
			"invalid_grant",
		);

		const startDevice = (jti: string) =>
			postOAuth(
				{ scope, resource },
				jti,
				clientId,
				issuer,
				issuerMetadata.device_authorization_endpoint,
			);
		const deviceStart = await startDevice("device-start");
		expect(deviceStart.status).toBe(200);
		expect(deviceStart.headers.get("cache-control")).toBe("no-store");
		const device = await deviceStart.json<{
			device_code: string;
			user_code: string;
			verification_uri: string;
		}>();
		// Agents refuse a link that is not on the issuer's or company's host.
		expect(device.verification_uri).toBe(`${issuer}/device`);
		const devicePage = await get(device.verification_uri);
		expect(devicePage.status).toBe(302);
		const verification = new URL(devicePage.headers.get("location")!);
		expect(verification.origin + verification.pathname).toBe(
			`${osOrigin}/oauth/consent`,
		);
		expect(verification.searchParams.get("poppy_device")).toBe("1");
		const poll = (
			jti: string,
			deviceCode = device.device_code,
			target: string | null = resource,
		) =>
			postOAuth(
				{
					grant_type: POPPY_DEVICE_GRANT,
					device_code: deviceCode,
					...(target !== null && { resource: target }),
				},
				jti,
			);
		expect(await (await poll("device-pending")).json()).toEqual({
			error: "authorization_pending",
		});
		expect(await (await poll("device-early")).json()).toEqual({
			error: "slow_down",
		});
		const verifyDevice = {
			organizationId: verification.searchParams.get("poppy_org")!,
			userCode: device.user_code.toLowerCase().replace("-", ""),
		};
		await expect(machine.previewConsent(verifyDevice)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(await summary({ user_code: device.user_code })).toEqual(
			agentSummary,
		);
		const devicePreview = await browser().previewConsent(verifyDevice);
		expect(devicePreview.scopes.map(({ name }) => name).join(" ")).toBe(scope);
		const approveDevice = {
			organizationId: verifyDevice.organizationId,
			token: devicePreview.decisionToken,
			approvedScopes: ["orders:read"],
		};
		await expect(
			browser("other-member", "subject-2").decideConsent(approveDevice),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(browser().decideConsent(approveDevice)).resolves.toEqual({
			redirect: null,
		});
		await expect(browser().decideConsent(approveDevice)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(
			await (await poll("device-retarget", device.device_code, company)).json(),
		).toEqual({ error: "invalid_target" });
		const deviceExchanges = await Promise.all([
			poll("device-exchange"),
			poll("device-replay"),
		]);
		expect(deviceExchanges.map((result) => result.status).sort()).toEqual([
			200, 400,
		]);
		const deviceTokens = await deviceExchanges
			.find((result) => result.ok)!
			.json<{
				access_token: string;
				refresh_token: string;
				scope: string;
			}>();
		expect(deviceTokens.scope).toBe("orders:read");
		await expect(
			verifyPersonalAgentAccessToken(secret, config, {
				token: deviceTokens.access_token,
				clientId,
				resource,
			}),
		).resolves.toMatchObject({
			subject: "fictional-member",
			clientId,
			scope: "orders:read",
		});
		const deviceRefresh = await refresh(
			deviceTokens.refresh_token,
			"device-refresh",
		);
		expect(deviceRefresh.status).toBe(200);
		const refreshedDevice = await deviceRefresh.json<{
			refresh_token: string;
			scope: string;
		}>();
		expect(refreshedDevice.scope).toBe("orders:read");
		await expect(browser().listConnected()).resolves.toMatchObject({
			items: [{ permissions: ["Read your orders"] }],
		});

		const declinedDevice = await (
			await startDevice("device-start-denied")
		).json<typeof device>();
		const declinedPreview = await browser().previewConsent({
			...verifyDevice,
			userCode: declinedDevice.user_code,
		});
		await browser().decideConsent({
			...approveDevice,
			token: declinedPreview.decisionToken,
			approvedScopes: [],
		});
		await expectOAuthError(
			poll("device-denied", declinedDevice.device_code),
			"access_denied",
		);
		await sql("UPDATE personal_agent_device_grants SET expires_at = 0");
		await expectOAuthError(
			poll("device-expired", declinedDevice.device_code),
			"expired_token",
		);

		// Configure the same resource in both tenants so only the issuer boundary
		// can reject the second call. The same client is valid in both tenants.
		await sql(
			"UPDATE organizations SET metadata = jsonb_set(metadata, '{personalAgentProtocol,mcpUrl}', to_jsonb($1::text)) WHERE id = 'org-other'",
			[resource],
		);
		for (const organization of ["company", "other"])
			await sql(
				"INSERT INTO apps (id, organization_id, name, slug, visibility, metadata) VALUES ($1, $2, $3, $4, 'public', $5)",
				[
					`app-${organization}`,
					`org-${organization}`,
					organization,
					organization,
					JSON.stringify({ mcpConfig: { authMode: "public" } }),
				],
			);
		const mcpApproval = await decideFreshConsent([POPPY_SCOPES.mcp]);
		const mcpExchange = await tokenRequest(
			resource,
			"mcp-for-disconnect",
			clientId,
			new URL(mcpApproval.redirect!).searchParams.get("code")!,
		);
		expect(mcpExchange.status).toBe(200);
		const mcpTokens = await mcpExchange.json<{
			access_token: string;
			refresh_token: string;
		}>();
		async function signedRequest(
			path: string,
			method: "GET" | "POST",
			organization = "company",
			accessToken = mcpTokens.access_token,
		) {
			const url = `${resource}${path}`;
			const proof = await client.sessionHeaders({
				url,
				method,
				accessToken,
				audience: `${origin}/poppy/issuer/org-${organization}`,
				identity: SIMULATED_PERSONAL_AGENT_IDENTITIES[0]!,
			});
			return {
				url,
				method,
				accessToken,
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
		// Reusing a refresh token ended the first grant, and its access token.
		expect(
			await verifySignedOutPersonalAgentSession(
				db,
				await signedRequest("", "POST", "company", access_token),
				env,
			),
		).toMatchObject({ status: "invalid_token" });
		// The MCP token belongs to the MCP address only. The other endpoints take
		// the default token, then check its scopes.
		const { access_token: defaultToken } =
			await issueInitialPersonalAgentTokens(secret, config, {
				id: "default-grant",
				subject: "fictional-member",
				clientId,
				resource: company,
				scope: "poppy:mcp",
				claim: async () => true,
			});
		await sql(
			"INSERT INTO personal_agent_refresh_grants (organization_id, id, expires_at, user_id, client_id, scope, last_used_at) VALUES ('org-company', 'default-grant', $1, 'fictional-member', $2, 'poppy:mcp', 0)",
			[Date.now() + 60_000, clientId],
		);
		for (const [accessToken, error, httpStatus] of [
			[deviceTokens.access_token, "invalid_token", 401],
			[defaultToken, "insufficient_scope", 403],
		] as const) {
			const signed = (path: string, method: "GET" | "POST") =>
				signedRequest(path, method, "company", accessToken);
			expect(
				await personalAgentInterfaces(
					db,
					env,
					await signed("/poppy/tasks", "GET"),
				),
			).toMatchObject({ status: error });
			expect(
				await personalAgentInterfaces(db, env, {
					...(await signed("/poppy/feedback", "POST")),
					report: { task: "Example", description: "Test feedback" },
				}),
			).toMatchObject({ status: error });
			expect(
				await personalAgentConversation(
					db,
					env,
					await signed("/poppy/conversations", "POST"),
				),
			).toEqual({ httpStatus, body: { error } });
		}

		// Account settings: one entry for all of the agent's active grants.
		vi.setSystemTime(Date.now() + 1000);
		const connected = {
			organizationId: "org-company",
			organizationName: "company",
			clientId,
			clientName: "Test Agent",
			domain: "agent.example",
			permissions: [
				"Use the company's public MCP tools. A tool can send information or make a change.",
				"Read your orders",
			],
			lastUsedAt: new Date().toISOString(),
		};
		const accountRequest = async (token: string) =>
			(
				await verifySignedOutPersonalAgentSession(
					db,
					await signedRequest("", "POST", "company", token),
					env,
				)
			).status;
		expect(await accountRequest(mcpTokens.access_token)).toBe("accepted");
		await expect(browser().listConnected()).resolves.toEqual({
			items: [connected],
		});
		const agent = { organizationId: "org-company", clientId };
		await expect(machine.listConnected()).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(machine.disconnect(agent)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const otherMember = browser("other-member", "subject-2");
		await expect(otherMember.listConnected()).resolves.toEqual({ items: [] });
		await expect(otherMember.disconnect(agent)).resolves.toEqual({
			disconnected: false,
		});
		expect(await accountRequest(mcpTokens.access_token)).toBe("accepted");

		// Neither sign-in selected a service. Narrow this access token, then
		// use the replacement refresh token for the full original grant.
		const serviceScopes = [POPPY_SCOPES.mcp, POPPY_SCOPES.tasks].join(" ");
		await sql(
			"UPDATE organizations SET metadata = jsonb_set(metadata, '{personalAgentProtocol,directSignIn,scopes}', $1::jsonb) WHERE id = 'org-company'",
			[
				JSON.stringify({
					[POPPY_SCOPES.mcp]: "Use tools",
					[POPPY_SCOPES.tasks]: "List tasks",
				}),
			],
		);
		authorizationUrl.searchParams.set("scope", serviceScopes);
		authorizationUrl.searchParams.delete("resource");
		const linkApproval = await decideFreshConsent(serviceScopes.split(" "));
		const link = await tokenRequest(
			null,
			"default-link",
			clientId,
			new URL(linkApproval.redirect!).searchParams.get("code")!,
		);
		const unrestricted = await (
			await postOAuth(
				{ scope: serviceScopes },
				"default-device",
				clientId,
				issuer,
				issuerMetadata.device_authorization_endpoint,
			)
		).json<typeof device>();
		const previewDevice = await browser().previewConsent({
			...verifyDevice,
			userCode: unrestricted.user_code,
		});
		await browser().decideConsent({
			...approveDevice,
			token: previewDevice.decisionToken,
			approvedScopes: serviceScopes.split(" "),
		});
		const deviceGrant = await poll(
			"default-poll",
			unrestricted.device_code,
			null,
		);
		for (const [index, response] of [link, deviceGrant].entries()) {
			expect(response.status).toBe(200);
			const initial = await response.json<typeof deviceTokens>();
			await expectOAuthError(
				refresh(initial.refresh_token, "widen-" + index, {
					scope: serviceScopes + " extra",
				}),
				"invalid_scope",
			);
			const narrow = await (
				await refresh(initial.refresh_token, "narrow-" + index, {
					resource,
					scope: POPPY_SCOPES.mcp,
				})
			).json<typeof deviceTokens>();
			expect(narrow.scope).toBe(POPPY_SCOPES.mcp);
			expect(await accountRequest(narrow.access_token)).toBe("accepted");
			await expect(
				verifyPersonalAgentAccessToken(secret, config, {
					token: narrow.access_token,
					clientId,
					resource,
				}),
			).resolves.toMatchObject({ scope: POPPY_SCOPES.mcp });
			const full = await (
				await refresh(narrow.refresh_token, "full-" + index)
			).json<typeof deviceTokens>();
			await expect(
				verifyPersonalAgentAccessToken(secret, config, {
					token: full.access_token,
					clientId,
					resource: company,
				}),
			).resolves.toMatchObject({ scope: serviceScopes });
			expect(
				await personalAgentInterfaces(
					db,
					env,
					await signedRequest(
						"/poppy/tasks",
						"GET",
						"company",
						full.access_token,
					),
				),
			).toMatchObject({ status: "accepted" });
		}

		await expect(browser().disconnect(agent)).resolves.toEqual({
			disconnected: true,
		});
		await expect(browser().listConnected()).resolves.toEqual({ items: [] });
		await expectOAuthError(
			refresh(refreshedDevice.refresh_token, "device-after-disconnect"),
			"invalid_grant",
		);
		await expectOAuthError(
			refresh(mcpTokens.refresh_token, "mcp-after-disconnect"),
			"invalid_grant",
		);
		expect(await accountRequest(mcpTokens.access_token)).toBe("invalid_token");
		expect(
			await personalAgentConversation(
				db,
				env,
				await signedRequest(
					"/poppy/conversations",
					"POST",
					"company",
					defaultToken,
				),
			),
		).toEqual({ httpStatus: 401, body: { error: "invalid_token" } });

		// A pre-migration grant has no account or client ID to disconnect.
		const legacy = await issueInitialPersonalAgentTokens(secret, config, {
			id: "legacy-grant",
			subject: "fictional-member",
			clientId,
			resource,
			scope,
			claim: async ({ expiresAt }) => {
				await sql(
					"INSERT INTO personal_agent_refresh_grants (organization_id, id, expires_at) VALUES ('org-company', 'legacy-grant', $1)",
					[expiresAt * 1000],
				);
				return true;
			},
		});
		await expectOAuthError(
			refresh(legacy.refresh_token, "legacy-must-reconnect"),
			"invalid_grant",
		);
		expect(await accountRequest(legacy.access_token)).toBe("invalid_token");
	} finally {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	}
});
