import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import {
	createDescopeMcpServerClient,
	deleteDescopeMcpServerClient,
	deleteDescopeMcpServerClients,
	getDescopeMcpServerClientSecret,
	searchDescopeMcpServerClients,
} from "@tedix/auth/aih-client";
import { loadDescopeMcpServer } from "@tedix/auth/aih-mcp-server";
import { exchangeAihClientCredentials } from "@tedix/auth/aih-token";
import { validateToken } from "@tedix/auth/jwt";
import { verifyExchangedToken } from "@tedix/auth/token-exchange";
import { verifyExternalAgentWorkloadGrant } from "@tedix/auth/workload-identity";
import { createDbClient } from "@tedix/db/client";
import { listPendingExternalAgentProviderCleanup } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { listReapableExternalAgentMcpCredentials } from "@tedix/db/queries/external-agent-identity/mcp-credential-reaping";
import { apiKeys } from "@tedix/db/schema/api-keys";
import * as agentTables from "@tedix/db/schema/external-agent-identity";
import { principalIdentities } from "@tedix/db/schema/principal-identities";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	forgetMcpServerClients,
	forgetMcpServerRegistrations,
} from "../../lib/provider-facts-cache";
import type { BaseContext } from "../orpc";
import { externalAgentIdentityContractRouter } from "./external-agent-identity";

vi.mock("@tedix/auth/aih-client", async (load) => ({
	...(await load<typeof import("@tedix/auth/aih-client")>()),
	createDescopeMcpServerClient: vi.fn(),
	deleteDescopeMcpServerClient: vi.fn(),
	deleteDescopeMcpServerClients: vi.fn(),
	getDescopeMcpServerClientSecret: vi.fn(),
	searchDescopeMcpServerClients: vi.fn(),
}));
vi.mock("@tedix/auth/aih-mcp-server", async (load) => ({
	...(await load<typeof import("@tedix/auth/aih-mcp-server")>()),
	loadDescopeMcpServer: vi.fn(),
}));
vi.mock("@tedix/auth/aih-token", async (load) => ({
	...(await load<typeof import("@tedix/auth/aih-token")>()),
	exchangeAihClientCredentials: vi.fn(),
}));
vi.mock("@tedix/auth/jwt", async (load) => ({
	...(await load<typeof import("@tedix/auth/jwt")>()),
	validateToken: vi.fn(),
}));

const ORG = "00000000-0000-4000-8000-000000000001";
const KEY_PRINCIPAL = "00000000-0000-4000-8000-000000000010";
const RESOURCE = "https://tedix-unified.mcp.tedix.dev/mcp";
const BINDING = {
	id: "binding-record",
	clientId: "binding-client",
	clientSecret: "binding-secret",
};
const ENV = {
	ENVIRONMENT: "test",
	DESCOPE_PROJECT_ID: "Ptest",
	DESCOPE_MANAGEMENT_KEY: "fictional-management",
	SECRETS_MASTER_KEY: "fixture-only-secret",
	PLATFORM_SERVICE_TOKEN: "fixture-signing",
} as unknown as CloudflareEnv;

let sqlite: DatabaseSync;
let db: ReturnType<typeof createDbClient>;

beforeEach(async () => {
	forgetMcpServerRegistrations();
	forgetMcpServerClients();
	vi.mocked(loadDescopeMcpServer).mockReset();
	vi.mocked(createDescopeMcpServerClient).mockReset();
	vi.mocked(deleteDescopeMcpServerClient).mockReset();
	vi.mocked(exchangeAihClientCredentials).mockReset();
	vi.mocked(getDescopeMcpServerClientSecret).mockReset();
	vi.mocked(searchDescopeMcpServerClients).mockReset();
	vi.mocked(validateToken).mockReset();
	sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(
		[apiKeys, principalIdentities, ...Object.values(agentTables)]
			.flatMap(tableDdl)
			.join(";"),
	);
	db = createDbClient(createD1Facade(sqlite));
	await db.insert(apiKeys).values({
		id: "legacy-key",
		organizationId: ORG,
		name: "Legacy",
		keyHash: "fictional-hash",
		keyPreview: "legacy",
		status: "active",
	});
	await db.insert(agentTables.externalAgentPrincipals).values({
		id: KEY_PRINCIPAL,
		organizationId: ORG,
		key: "legacy",
		displayName: "Legacy key principal",
		credentialBindingType: "api_key",
		credentialBindingId: "legacy-key",
		createdByType: "user",
		createdById: "fixture-owner",
		metadata: { provisionedBy: "tedix-cli", allowedScopes: ["mcp:work.read"] },
	});
	vi.mocked(loadDescopeMcpServer).mockResolvedValue({
		approvedScopes: {
			connectionsScopes: [
				{ name: "mcp:work.read" },
				{ name: "mcp:work.write" },
			],
		},
	} as never);
	vi.mocked(createDescopeMcpServerClient).mockResolvedValue(BINDING);
	vi.mocked(deleteDescopeMcpServerClient).mockResolvedValue(undefined as never);
});
afterEach(() => {
	sqlite.close();
});

function context(
	auth:
		| { type: "user"; role?: string }
		| { type: "apikey"; id: string }
		| {
				type: "service-binding";
				path: "authorizeWorkloadSession" | "issueMcpCredential";
		  },
	env: CloudflareEnv = ENV,
): BaseContext {
	const ctx = {
		authType: auth.type,
		user: auth.type === "user" ? { sub: "fixture-owner" } : undefined,
		userRole: auth.type === "user" ? (auth.role ?? "admin") : undefined,
		apiKey:
			auth.type === "apikey"
				? { id: auth.id, name: "Legacy", organizationId: ORG, scopes: [] }
				: undefined,
		organizationId: ORG,
		db,
		env,
		headers: new Headers(
			auth.type === "service-binding"
				? {
						"X-Service-Binding": "true",
						"X-Tedix-Caller-Type": "mcp-edge-external-agent-workload-exchange",
					}
				: {},
		),
		rateLimiter: { limit: async () => ({ success: true }) },
		url: new URL(
			auth.type === "service-binding"
				? `https://api/rpc/externalAgentIdentity/${auth.path}`
				: "https://api.tedix.test/rpc/external-agents",
		),
		waitUntil: () => {},
	} as unknown as BaseContext;
	vi.spyOn(ctx.db.query.apps, "findFirst").mockResolvedValue({
		metadata: { mcpConfig: { descopeResourceId: "resource" } },
	} as never);
	return ctx;
}

function client(ctx: BaseContext) {
	return createRouterClient(externalAgentIdentityContractRouter, {
		context: ctx,
	});
}

async function bootstrapM2m(scopes = ["mcp:work.read"]) {
	return client(context({ type: "user" })).createPrincipal({
		organizationId: ORG,
		key: "codex-m2m",
		displayName: "Codex M2M",
		credentialBindingType: "aih_m2m",
		mcpServerUrl: RESOURCE,
		scopes,
		metadata: { provisionedBy: "tedix-cli" },
	});
}

function m2mToken(overrides: Record<string, unknown> = {}) {
	const now = Math.floor(Date.now() / 1_000);
	vi.mocked(validateToken).mockResolvedValue({
		client_id: BINDING.clientId,
		iss: "Ptest",
		iat: now,
		exp: now + 600,
		jti: "jti-1",
		...overrides,
	} as never);
	return `${btoa(JSON.stringify({ alg: "RS256" }))}.${btoa(
		JSON.stringify({
			iss: `https://api.descope.com/v1/apps/agentic/Ptest/RS1`,
		}),
	)}.fixture`;
}

const tuple = {
	externalSessionKey: "codex:session-m2m",
	harness: "codex",
	harnessVersion: "1",
	modelProvider: "openai",
	modelId: "gpt-5.6",
	modelVersion: "2026-10-28",
};

describe("external-agent M2M binding", () => {
	it("binds a new principal to its own AIH client and returns the secret once", async () => {
		const created = await bootstrapM2m();
		expect(created.credentialBindingType).toBe("aih_m2m");
		expect(created.credentialBindingId).toBe(BINDING.id);
		expect(created.credential).toEqual({
			clientId: BINDING.clientId,
			clientSecret: BINDING.clientSecret,
			tokenUrl: "https://api.descope.com/oauth2/v1/apps/token",
			resource: RESOURCE,
		});
		expect(created.metadata).toMatchObject({
			provisionedBy: "tedix-cli",
			allowedScopes: ["mcp:work.read"],
			aihClientId: BINDING.clientId,
			aihMcpServerId: "resource",
		});
		expect(
			vi.mocked(createDescopeMcpServerClient).mock.calls[0]?.[1],
		).toMatchObject({
			mcpServerId: "resource",
			scopes: ["mcp:work.read"],
			tags: expect.arrayContaining(["external-agent-binding"]),
		});
		// The secret is handed back, never stored.
		expect(
			JSON.stringify(
				sqlite.prepare("SELECT metadata FROM external_agent_principals").all(),
			),
		).not.toContain(BINDING.clientSecret);
		expect(
			sqlite
				.prepare(
					"SELECT subject FROM principal_identities WHERE principal_id = ?",
				)
				.get(created.id),
		).toEqual({ subject: BINDING.clientId });
		expect(sqlite.prepare("SELECT count(*) AS n FROM api_keys").get()).toEqual({
			n: 1,
		});
	});

	it("refuses scopes the MCP server has not approved before minting a client", async () => {
		await expect(bootstrapM2m(["mcp:settings.admin"])).rejects.toThrow(
			/not approved|scope/i,
		);
		expect(createDescopeMcpServerClient).not.toHaveBeenCalled();
	});

	it("leaves out connection scopes the resource does not register instead of failing a spent approval", async () => {
		const created = await bootstrapM2m([
			"mcp:work.read",
			"connections.execute",
		]);
		expect(created.metadata).toMatchObject({
			allowedScopes: ["mcp:work.read"],
		});
		expect(
			vi.mocked(createDescopeMcpServerClient).mock.calls[0]?.[1],
		).toMatchObject({ scopes: ["mcp:work.read"] });
	});

	it("requires owner or admin authority", async () => {
		await expect(
			client(context({ type: "user", role: "member" })).createPrincipal({
				organizationId: ORG,
				key: "codex-m2m",
				displayName: "Codex M2M",
				credentialBindingType: "aih_m2m",
				mcpServerUrl: RESOURCE,
				scopes: ["mcp:work.read"],
			}),
		).rejects.toThrow(/owner\/admin authority/);
		expect(createDescopeMcpServerClient).not.toHaveBeenCalled();
	});

	it("opens a session for the principal's own token, within its ceiling, reusing a still-valid bearer", async () => {
		const created = await bootstrapM2m();
		const edge = client(
			context({ type: "service-binding", path: "authorizeWorkloadSession" }),
		);
		const authorized = await edge.authorizeWorkloadSession({
			organizationId: ORG,
			principalId: created.id,
			subjectToken: m2mToken(),
			...tuple,
			scopes: ["mcp:work.read"],
		});
		expect(authorized.session.principalId).toBe(created.id);
		expect(authorized.session.externalSessionKey).toBe(
			tuple.externalSessionKey,
		);
		const grant = await verifyExternalAgentWorkloadGrant(
			authorized.grantToken,
			{
				secret: ENV.SECRETS_MASTER_KEY,
				principalId: created.id,
				sessionId: authorized.session.id,
			},
		);
		expect(grant.scopes).toEqual(["mcp:work.read"]);
		expect(grant.federation).toBeUndefined();

		// Descope returns the same still-valid bearer to every holder of the
		// binding client; the recorded assertion use authorizes the next
		// session too, linked to the same exchange.
		const reused = await edge.authorizeWorkloadSession({
			organizationId: ORG,
			principalId: created.id,
			subjectToken: m2mToken(),
			...tuple,
			externalSessionKey: "codex:session-replay",
			scopes: ["mcp:work.read"],
		});
		const reusedGrant = await verifyExternalAgentWorkloadGrant(
			reused.grantToken,
			{
				secret: ENV.SECRETS_MASTER_KEY,
				principalId: created.id,
				sessionId: reused.session.id,
			},
		);
		expect(reusedGrant.exchangeId).toBe(grant.exchangeId);

		// Wider than the ceiling granted at bootstrap is refused.
		await expect(
			edge.authorizeWorkloadSession({
				organizationId: ORG,
				principalId: created.id,
				subjectToken: m2mToken({ jti: "jti-2" }),
				...tuple,
				externalSessionKey: "codex:session-wide",
				scopes: ["mcp:work.read", "mcp:work.write"],
			}),
		).rejects.toThrow();
		expect(
			sqlite.prepare("SELECT count(*) AS n FROM external_agent_sessions").get(),
		).toEqual({ n: 2 });
	});

	it("refuses a token from another client, a human token, or an unbound principal", async () => {
		const created = await bootstrapM2m();
		const edge = client(
			context({ type: "service-binding", path: "authorizeWorkloadSession" }),
		);
		const request = (subjectToken: string, principalId = created.id) =>
			edge.authorizeWorkloadSession({
				organizationId: ORG,
				principalId,
				subjectToken,
				...tuple,
				scopes: ["mcp:work.read"],
			});
		await expect(
			request(m2mToken({ client_id: "someone-elses-client" })),
		).rejects.toThrow(/does not match the bound principal/);
		await expect(
			request(m2mToken({ email: "person@example.test", sub: "user-1" })),
		).rejects.toThrow(/not a client-credentials token/);
		vi.mocked(validateToken).mockRejectedValueOnce(new Error("bad signature"));
		await expect(request("not-a-token")).rejects.toThrow(/invalid/);
		// An API-key principal never accepts a bearer assertion.
		await expect(request(m2mToken(), KEY_PRINCIPAL)).rejects.toThrow(
			/not an active workload identity/,
		);
		expect(
			sqlite.prepare("SELECT count(*) AS n FROM external_agent_sessions").get(),
		).toEqual({ n: 0 });
	});

	describe("GitHub workload identity outages", () => {
		const SUBJECT = "repo:example/project:ref:refs/heads/main";
		const federation = {
			clientId: "shared-client",
			resource: RESOURCE,
			repository: "example/project",
			ref: "refs/heads/main",
			workflowRef: "example/project/.github/workflows/ci.yml@refs/heads/main",
		};
		const encode = (value: unknown) =>
			btoa(JSON.stringify(value))
				.replaceAll("+", "-")
				.replaceAll("/", "_")
				.replace(/=+$/, "");
		const githubToken = (aud: string) => {
			const now = Math.floor(Date.now() / 1_000);
			return `${encode({ alg: "RS256", kid: "github-key" })}.${encode({
				iss: "https://token.actions.githubusercontent.com",
				aud,
				sub: SUBJECT,
				jti: "run-1",
				iat: now,
				exp: now + 300,
				repository: federation.repository,
				ref: federation.ref,
				workflow_ref: federation.workflowRef,
			})}.${encode("signature")}`;
		};
		async function githubPrincipal(withFederation: boolean) {
			const created = await bootstrapM2m();
			sqlite
				.prepare(
					"UPDATE external_agent_principals SET credential_binding_type = 'github_actions_oidc', credential_binding_id = ?, metadata = ? WHERE id = ?",
				)
				.run(
					SUBJECT,
					JSON.stringify({
						allowedScopes: ["mcp:work.read"],
						...(withFederation ? { workloadFederation: federation } : {}),
					}),
					created.id,
				);
			return created.id;
		}
		const authorize = (principalId: string, subjectToken: string) =>
			client(
				context({ type: "service-binding", path: "authorizeWorkloadSession" }),
			).authorizeWorkloadSession({
				organizationId: ORG,
				principalId,
				subjectToken,
				...tuple,
				scopes: ["mcp:work.read"],
			});
		afterEach(() => vi.unstubAllGlobals());

		it("reports an unreachable GitHub key set as unavailable, but a bad signature as unauthorized", async () => {
			const principalId = await githubPrincipal(false);
			vi.stubGlobal(
				"fetch",
				vi.fn().mockRejectedValue(new Error("network down")),
			);
			await expect(
				authorize(principalId, githubToken("tedix-external-agent-workload")),
			).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
			vi.stubGlobal(
				"fetch",
				vi.fn().mockResolvedValue(new Response("", { status: 502 })),
			);
			await expect(
				authorize(principalId, githubToken("tedix-external-agent-workload")),
			).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

			const { publicKey } = await crypto.subtle.generateKey(
				{
					name: "RSASSA-PKCS1-v1_5",
					modulusLength: 2048,
					publicExponent: new Uint8Array([1, 0, 1]),
					hash: "SHA-256",
				},
				true,
				["sign", "verify"],
			);
			const jwk = await crypto.subtle.exportKey("jwk", publicKey);
			vi.stubGlobal(
				"fetch",
				vi.fn().mockResolvedValue(
					Response.json({
						keys: [{ ...jwk, kid: "github-key", alg: "RS256" }],
					}),
				),
			);
			await expect(
				authorize(principalId, githubToken("tedix-external-agent-workload")),
			).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		});

		it.each([
			["a 503 response", () => new Response("", { status: 503 })],
			["a rejected request", () => Promise.reject(new Error("network down"))],
		])(
			"reports a Descope exchange failure (%s) as unavailable",
			async (_, outcome) => {
				const principalId = await githubPrincipal(true);
				vi.stubGlobal(
					"fetch",
					vi.fn().mockImplementation(async () => outcome()),
				);
				await expect(
					authorize(principalId, githubToken(federation.clientId)),
				).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
			},
		);

		it("keeps a Descope rejection of the assertion unauthorized", async () => {
			const principalId = await githubPrincipal(true);
			vi.stubGlobal(
				"fetch",
				vi.fn().mockResolvedValue(new Response("", { status: 401 })),
			);
			await expect(
				authorize(principalId, githubToken(federation.clientId)),
			).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		});
	});

	it("exchanges only approved scopes when enrollment requests a scope the resource no longer approves", async () => {
		const requestedScopes = ["mcp:work.read", "connections.execute"];
		vi.mocked(loadDescopeMcpServer).mockResolvedValue({
			approvedScopes: {
				connectionsScopes: requestedScopes.map((name) => ({ name })),
			},
		} as never);
		const created = await bootstrapM2m(requestedScopes);
		forgetMcpServerRegistrations();
		vi.mocked(loadDescopeMcpServer).mockResolvedValue({
			approvedScopes: {
				connectionsScopes: [
					{ name: "mcp:work.read" },
					{ name: "mcp:work.write" },
				],
			},
		} as never);
		const edge = client(
			context({ type: "service-binding", path: "authorizeWorkloadSession" }),
		);
		const authorized = await edge.authorizeWorkloadSession({
			organizationId: ORG,
			principalId: created.id,
			subjectToken: m2mToken(),
			...tuple,
			scopes: requestedScopes,
		});
		const ctx = context({
			type: "service-binding",
			path: "issueMcpCredential",
		});
		ctx.headers.set(
			"X-Tedix-External-Agent-Workload-Grant",
			authorized.grantToken,
		);
		const issued = await client(ctx).issueMcpCredential({
			organizationId: ORG,
			principalId: created.id,
			sessionId: authorized.session.id,
			scopes: requestedScopes,
			mcpServerUrl: RESOURCE,
		});
		const claims = await verifyExchangedToken(issued.accessToken, {
			secret: ENV.PLATFORM_SERVICE_TOKEN,
			audience: RESOURCE,
		});
		expect(claims.scopes).toEqual(["mcp:work.read"]);
		expect(issued.clientRecordId).toMatch(/^session:/);
		expect(issued.expiresIn).toBeLessThanOrEqual(300);
		expect(createDescopeMcpServerClient).toHaveBeenCalledTimes(1); // Principal enrollment only.
		expect(exchangeAihClientCredentials).not.toHaveBeenCalled();
		expect(
			sqlite
				.prepare(
					"SELECT client_record_id, scopes FROM external_agent_mcp_credentials WHERE session_id = ?",
				)
				.all(authorized.session.id),
		).toEqual([
			{
				client_record_id: issued.clientRecordId,
				scopes: JSON.stringify(["mcp:work.read"]),
			},
		]);
	});

	it("rotates the once-only credential when an approved enrollment repeats for the same key", async () => {
		const created = await bootstrapM2m();
		const rotated = {
			id: "binding-record-2",
			clientId: "binding-client-2",
			clientSecret: "binding-secret-2",
		};
		vi.mocked(createDescopeMcpServerClient).mockResolvedValueOnce(rotated);
		const reenrolled = await bootstrapM2m();
		expect(reenrolled.id).toBe(created.id);
		expect(reenrolled.credentialBindingId).toBe(rotated.id);
		expect(reenrolled.credential).toEqual({
			clientId: rotated.clientId,
			clientSecret: rotated.clientSecret,
			tokenUrl: "https://api.descope.com/oauth2/v1/apps/token",
			resource: RESOURCE,
		});
		expect(reenrolled.metadata).toMatchObject({
			aihClientId: rotated.clientId,
			aihMcpServerId: "resource",
		});
		// The superseded client and identity are retired; the new one is bound.
		expect(
			await listPendingExternalAgentProviderCleanup(db, {
				organizationId: ORG,
				principalId: created.id,
			}),
		).toEqual([]);
		expect(deleteDescopeMcpServerClient).toHaveBeenCalledWith(
			expect.anything(),
			{
				id: BINDING.id,
				mcpServerId: "resource",
			},
		);
		expect(
			sqlite
				.prepare(
					"SELECT subject, status FROM principal_identities WHERE principal_id = ? ORDER BY subject",
				)
				.all(created.id),
		).toEqual([
			{ subject: BINDING.clientId, status: "revoked" },
			{ subject: rotated.clientId, status: "active" },
		]);
		expect(
			sqlite
				.prepare(
					"SELECT credential_binding_id FROM external_agent_principals WHERE id = ?",
				)
				.get(created.id),
		).toEqual({ credential_binding_id: rotated.id });
		expect(
			sqlite
				.prepare(
					"SELECT count(*) AS n FROM external_agent_principals WHERE credential_binding_type = 'aih_m2m'",
				)
				.get(),
		).toEqual({ n: 1 });
	});

	it("keeps re-enrollment successful and queues a superseded client that Descope failed to delete", async () => {
		const created = await bootstrapM2m();
		const rotated = {
			id: "binding-record-2",
			clientId: "binding-client-2",
			clientSecret: "binding-secret-2",
		};
		vi.mocked(createDescopeMcpServerClient).mockResolvedValueOnce(rotated);
		vi.mocked(deleteDescopeMcpServerClient).mockRejectedValueOnce(
			new Error("provider unavailable"),
		);
		using warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const reenrolled = await bootstrapM2m();
		expect(reenrolled).toMatchObject({
			id: created.id,
			credentialBindingId: rotated.id,
			credential: {
				clientId: rotated.clientId,
				clientSecret: rotated.clientSecret,
			},
		});
		const params = { organizationId: ORG, principalId: created.id };
		const pending = [{ clientRecordId: BINDING.id, mcpServerId: "resource" }];
		expect(warn).toHaveBeenCalledWith(
			"Superseded external-agent binding provider cleanup failed",
			{ ...params, ...pending[0], exception: { type: "Error" } },
		);
		expect(await listPendingExternalAgentProviderCleanup(db, params)).toEqual(
			pending,
		);
		expect(
			await listReapableExternalAgentMcpCredentials(db, {
				expiredBefore: new Date().toISOString(),
				limit: 10,
			}),
		).toEqual(pending);

		await client(context({ type: "user" })).disablePrincipal({
			...params,
			reason: "machine retired",
		});
		expect(deleteDescopeMcpServerClients).toHaveBeenCalledWith(
			expect.anything(),
			{ mcpServerId: "resource", ids: [BINDING.id] },
		);
		expect(await listPendingExternalAgentProviderCleanup(db, params)).toEqual(
			[],
		);
	});

	it("still refuses re-enrollment for a different MCP resource", async () => {
		await bootstrapM2m();
		vi.mocked(createDescopeMcpServerClient).mockResolvedValueOnce({
			id: "binding-record-other",
			clientId: "binding-client-other",
			clientSecret: "binding-secret-other",
		});
		await expect(
			client(context({ type: "user" })).createPrincipal({
				organizationId: ORG,
				key: "codex-m2m",
				displayName: "Codex M2M",
				credentialBindingType: "aih_m2m",
				mcpServerUrl: "https://other-app.mcp.tedix.dev/mcp",
				scopes: ["mcp:work.read"],
			}),
		).rejects.toThrow(/binding|owned/i);
	});

	it("deletes the binding client when the principal is disabled", async () => {
		const created = await bootstrapM2m();
		await client(context({ type: "user" })).disablePrincipal({
			organizationId: ORG,
			principalId: created.id,
			reason: "machine retired",
		});
		expect(deleteDescopeMcpServerClient).toHaveBeenCalledWith(
			expect.anything(),
			{ id: BINDING.id, mcpServerId: "resource" },
		);
		expect(
			sqlite
				.prepare("SELECT status FROM principal_identities WHERE subject = ?")
				.get(BINDING.clientId),
		).toEqual({ status: "revoked" });
		expect(
			sqlite
				.prepare("SELECT status FROM external_agent_principals WHERE id = ?")
				.get(created.id),
		).not.toEqual({ status: "active" });
	});
});

describe("session token exchange canary", () => {
	async function openSession(
		principalId: string,
		externalSessionKey: string,
		env: CloudflareEnv,
	) {
		const authorized = await client(
			context({ type: "service-binding", path: "authorizeWorkloadSession" }),
		).authorizeWorkloadSession({
			organizationId: ORG,
			principalId,
			subjectToken: m2mToken({ jti: externalSessionKey }),
			...tuple,
			externalSessionKey,
			scopes: ["mcp:work.read"],
		});
		const sessionId = authorized.session.id;
		const issue = () => {
			const ctx = context(
				{ type: "service-binding", path: "issueMcpCredential" },
				env,
			);
			ctx.headers.set(
				"X-Tedix-External-Agent-Workload-Grant",
				authorized.grantToken,
			);
			return client(ctx).issueMcpCredential({
				organizationId: ORG,
				principalId,
				sessionId,
				scopes: ["mcp:work.read"],
				mcpServerUrl: RESOURCE,
			});
		};
		// The MCP edge forwards the identity it verified from the bearer.
		const gateway = (clientRecordId: string) => {
			const ctx = context({
				type: "service-binding",
				path: "issueMcpCredential",
			});
			ctx.headers = new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Caller-Type": "mcp-edge-external-agent",
				"X-Tedix-External-Agent-Principal-Id": principalId,
				"X-Tedix-External-Agent-Session-Id": sessionId,
				"X-Tedix-External-Agent-Client-Record-Id": clientRecordId,
				"X-Tedix-Org-Id": ORG,
			});
			ctx.url = new URL(
				"https://api/rpc/externalAgentIdentity/revokeMcpCredential",
			);
			return client(ctx);
		};
		return { sessionId, issue, gateway };
	}

	it("keeps sessions outside the cohort on the leased provider path: one client per session, reused, fenced by the lease", async () => {
		const created = await bootstrapM2m();
		const env = {
			...ENV,
			EXTERNAL_AGENT_TOKEN_EXCHANGE: "00000000-0000-4000-8000-0000000000ff",
		} as CloudflareEnv;
		vi.mocked(createDescopeMcpServerClient).mockResolvedValueOnce({
			id: "session-record",
			clientId: "session-client",
			clientSecret: "session-secret",
		});
		vi.mocked(exchangeAihClientCredentials).mockResolvedValue({
			accessToken: "provider-token",
			expiresIn: 300,
		});
		const session = await openSession(created.id, "codex:leased", env);
		const first = await session.issue();
		expect(first).toMatchObject({
			accessToken: "provider-token",
			clientRecordId: "session-record",
		});
		const identityTags = [
			"external-agent",
			`external-agent-org:${ORG}`,
			`external-agent-principal:${created.id}`,
			`external-agent-session:${session.sessionId}`,
		];
		expect(createDescopeMcpServerClient).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({
				scopes: ["mcp:work.read"],
				tags: identityTags,
			}),
		);

		vi.mocked(searchDescopeMcpServerClients).mockResolvedValue([
			{
				id: "session-record",
				clientId: "session-client",
				status: "verified",
				scopes: ["mcp:work.read"],
				tags: identityTags,
			},
		] as never);
		vi.mocked(getDescopeMcpServerClientSecret).mockResolvedValue(
			"session-secret",
		);
		const second = await session.issue();
		expect(second.clientRecordId).toBe("session-record");
		expect(createDescopeMcpServerClient).toHaveBeenCalledTimes(2); // Binding plus one session client.
		expect(
			sqlite
				.prepare(
					"SELECT client_record_id, client_id FROM external_agent_mcp_credentials WHERE session_id = ?",
				)
				.all(session.sessionId),
		).toEqual([
			{ client_record_id: "session-record", client_id: "session-client" },
		]);
		expect(
			sqlite
				.prepare("SELECT count(*) AS n FROM external_agent_mcp_issuance_leases")
				.get(),
		).toEqual({ n: 0 });

		// A live lease held by another issuer refuses without minting a client.
		const now = new Date().toISOString();
		sqlite
			.prepare(
				"INSERT INTO external_agent_mcp_issuance_leases (id, organization_id, principal_id, session_id, mcp_server_id, owner_token, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'resource', 'other-issuer', ?, ?, ?)",
			)
			.run(
				"held-lease",
				ORG,
				created.id,
				session.sessionId,
				new Date(Date.now() + 60_000).toISOString(),
				now,
				now,
			);
		await expect(session.issue()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(createDescopeMcpServerClient).toHaveBeenCalledTimes(2);
	});

	it("reports a Descope failure during leased issuance as a bad gateway without its upstream text", async () => {
		const created = await bootstrapM2m();
		const env = {
			...ENV,
			EXTERNAL_AGENT_TOKEN_EXCHANGE: "00000000-0000-4000-8000-0000000000ff",
		} as CloudflareEnv;
		vi.mocked(createDescopeMcpServerClient).mockRejectedValueOnce(
			new Error("Descope 503: upstream-detail"),
		);
		const session = await openSession(created.id, "codex:outage", env);
		const failure = await session.issue().catch((error: unknown) => error);
		expect(failure).toMatchObject({
			code: "BAD_GATEWAY",
			message: "External-agent MCP credential issuance failed",
		});
	});

	it("logs a rejected cleanup delete of a half-issued client and still throws the issuance error", async () => {
		const created = await bootstrapM2m();
		const env = {
			...ENV,
			EXTERNAL_AGENT_TOKEN_EXCHANGE: "00000000-0000-4000-8000-0000000000ff",
		} as CloudflareEnv;
		vi.mocked(createDescopeMcpServerClient).mockResolvedValueOnce({
			id: "half-issued-record",
			clientId: "half-issued-client",
			clientSecret: "half-issued-secret",
		});
		vi.mocked(exchangeAihClientCredentials).mockRejectedValueOnce(
			new Error("token endpoint down"),
		);
		vi.mocked(deleteDescopeMcpServerClient).mockRejectedValueOnce(
			new Error("delete refused"),
		);
		const session = await openSession(created.id, "codex:half-issued", env);
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		await expect(session.issue()).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "External-agent MCP credential issuance failed",
		});
		expect(
			logged.mock.calls.filter(
				([message]) =>
					message === "[ExternalAgentIdentity] failed client cleanup",
			),
		).toEqual([
			[
				"[ExternalAgentIdentity] failed client cleanup",
				expect.objectContaining({ phase: "deleteDescopeMcpServerClient" }),
			],
		]);
	});

	it("exchanges for the cohort without a provider client, attributes each session, and refuses a revoked bearer while another session's survives", async () => {
		const created = await bootstrapM2m();
		const env = {
			...ENV,
			EXTERNAL_AGENT_TOKEN_EXCHANGE: `00000000-0000-4000-8000-0000000000ff, ${ORG}/${created.id}`,
		} as CloudflareEnv;
		const a = await openSession(created.id, "codex:canary-a", env);
		const b = await openSession(created.id, "codex:canary-b", env);
		const issuedA = await a.issue();
		const issuedB = await b.issue();
		expect(createDescopeMcpServerClient).toHaveBeenCalledTimes(1); // Principal enrollment only.
		expect(exchangeAihClientCredentials).not.toHaveBeenCalled();
		const claims = await verifyExchangedToken(issuedA.accessToken, {
			secret: ENV.PLATFORM_SERVICE_TOKEN,
			audience: RESOURCE,
		});
		expect(claims.sub).toBe(`external-agent-session:${a.sessionId}`);
		expect(claims.act).toEqual({ sub: `external-agent:${created.id}` });
		const attribution = sqlite.prepare(
			"SELECT principal_id, client_record_id, scopes FROM external_agent_mcp_credentials WHERE session_id = ?",
		);
		for (const [session, issued] of [
			[a, issuedA],
			[b, issuedB],
		] as const)
			expect(attribution.all(session.sessionId)).toEqual([
				{
					principal_id: created.id,
					client_record_id: issued.clientRecordId,
					scopes: JSON.stringify(["mcp:work.read"]),
				},
			]);

		await a.gateway(issuedA.clientRecordId).revokeMcpCredential({
			organizationId: ORG,
			principalId: created.id,
			sessionId: a.sessionId,
			clientRecordId: issuedA.clientRecordId,
		});
		expect(deleteDescopeMcpServerClient).not.toHaveBeenCalled();
		// The signature still verifies; the live revocation row refuses the replay.
		await expect(
			a.gateway(issuedA.clientRecordId).resolveSessionAuth({
				organizationId: ORG,
				principalId: created.id,
				sessionId: a.sessionId,
				clientRecordId: issuedA.clientRecordId,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const survivor = await b
			.gateway(issuedB.clientRecordId)
			.resolveSessionAuth({
				organizationId: ORG,
				principalId: created.id,
				sessionId: b.sessionId,
				clientRecordId: issuedB.clientRecordId,
			});
		expect(survivor.session.id).toBe(b.sessionId);
		expect(survivor.credentialScopes).toEqual(["mcp:work.read"]);
	});

	it("rebinds a live session bearer to Connect without widening, outliving or switching it", async () => {
		const created = await bootstrapM2m();
		const env = {
			...ENV,
			EXTERNAL_AGENT_TOKEN_EXCHANGE: `${ORG}/${created.id}`,
		} as CloudflareEnv;
		const a = await openSession(created.id, "codex:rebind-a", env);
		const b = await openSession(created.id, "codex:rebind-b", env);
		const source = await a.issue();
		const connect = "https://connect.mcp.tedix.dev/mcp";
		const rebind = (
			sessionId: string,
			scopes = ["mcp:work.read"],
			bearer = source.accessToken,
		) => {
			const ctx = context(
				{ type: "service-binding", path: "issueMcpCredential" },
				env,
			);
			ctx.headers.set("X-Tedix-External-Agent-Session-Bearer", bearer);
			return client(ctx).issueMcpCredential({
				organizationId: ORG,
				principalId: created.id,
				sessionId,
				scopes,
				mcpServerUrl: connect,
			});
		};
		const rebound = await rebind(a.sessionId);
		const [from, to] = await Promise.all([
			verifyExchangedToken(source.accessToken, {
				secret: ENV.PLATFORM_SERVICE_TOKEN,
				audience: RESOURCE,
			}),
			verifyExchangedToken(rebound.accessToken, {
				secret: ENV.PLATFORM_SERVICE_TOKEN,
				audience: connect,
			}),
		]);
		expect(to).toMatchObject({ sub: from.sub, act: from.act });
		expect(to.expiresAt).toBeLessThanOrEqual(from.expiresAt);
		expect(rebound.mcpServerUrl).toBe(connect);

		await expect(
			rebind(a.sessionId, ["mcp:work.read", "mcp:work.write"]),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(rebind(b.sessionId)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await a.gateway(source.clientRecordId).revokeMcpCredential({
			organizationId: ORG,
			principalId: created.id,
			sessionId: a.sessionId,
			clientRecordId: source.clientRecordId,
		});
		await expect(rebind(a.sessionId)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});
});
