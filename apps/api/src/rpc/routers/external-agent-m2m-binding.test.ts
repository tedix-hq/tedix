import { apps } from "@tedix/db/schema-pg/tables/access";
import { apiKeys } from "@tedix/db/schema-pg/tables/connections";
import { externalAgentPrincipals } from "@tedix/db/schema-pg/tables/external-agents";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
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
import { listPendingExternalAgentProviderCleanup } from "@tedix/db/queries/external-agent-identity/mcp-credential-provider-cleanup";
import { listReapableExternalAgentMcpCredentials } from "@tedix/db/queries/external-agent-identity/mcp-credential-reaping";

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
const OTHER_ORG = "00000000-0000-4000-8000-0000000000ff";
const KEY_PRINCIPAL = "00000000-0000-4000-8000-000000000010";
const RESOURCE = "https://tedix-unified.mcp.tedix.dev/mcp";
const READ_SCOPES = ["mcp:work.read"];
const WRITE_SCOPES = [...READ_SCOPES, "mcp:work.write"];
const BINDING = {
	id: "binding-record",
	clientId: "binding-client",
	clientSecret: "binding-secret",
};
const ROTATED_BINDING = {
	id: "binding-record-2",
	clientId: "binding-client-2",
	clientSecret: "binding-secret-2",
};
const ENV = {
	ENVIRONMENT: "test",
	DESCOPE_PROJECT_ID: "Ptest",
	DESCOPE_MANAGEMENT_KEY: "fictional-management",
	SECRETS_MASTER_KEY: "fixture-only-secret",
	PLATFORM_SERVICE_TOKEN: "fixture-signing",
} as unknown as CloudflareEnv;
const OUTSIDE_COHORT = { ...ENV, EXTERNAL_AGENT_TOKEN_EXCHANGE: OTHER_ORG };

let core: Awaited<ReturnType<typeof migratedCoreFixture>>;
let db: ReturnType<typeof createDbClient>;

beforeEach(async () => {
	forgetMcpServerRegistrations();
	forgetMcpServerClients();
	vi.resetAllMocks();
	core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, ORG);
	await core.db.insert(apps).values(
		["tedix-unified", "connect", "other-app"].map((slug) => ({
			id: slug,
			name: slug,
			slug,
			organizationId: ORG,
			metadata: { mcpConfig: { descopeResourceId: "resource" } },
		})),
	);

	db = core.db;
	await db.insert(apiKeys).values({
		id: "legacy-key",
		organizationId: ORG,
		name: "Legacy",
		keyHash: "fictional-hash",
		keyPreview: "legacy",
		status: "active",
	});
	await db.insert(externalAgentPrincipals).values({
		id: KEY_PRINCIPAL,
		organizationId: ORG,
		key: "legacy",
		displayName: "Legacy key principal",
		credentialBindingType: "api_key",
		credentialBindingId: "legacy-key",
		createdByType: "user",
		createdById: "fixture-owner",
		metadata: { allowedScopes: READ_SCOPES },
	});
	approveScopes(WRITE_SCOPES);
	vi.mocked(createDescopeMcpServerClient).mockResolvedValue(BINDING);
	vi.mocked(deleteDescopeMcpServerClient).mockResolvedValue(undefined as never);
});
afterEach(() => {
	vi.restoreAllMocks();
});

function approveScopes(scopes: string[]) {
	forgetMcpServerRegistrations();
	vi.mocked(loadDescopeMcpServer).mockResolvedValue({
		approvedScopes: { connectionsScopes: scopes.map((name) => ({ name })) },
	} as never);
}

function context(
	auth:
		| { type: "user"; role?: string }
		| {
				type: "service-binding";
				path: "authorizeWorkloadSession" | "issueMcpCredential";
		  },
	env: CloudflareEnv = ENV,
): BaseContext {
	return {
		authType: auth.type,
		user: auth.type === "user" ? { sub: "fixture-owner" } : undefined,
		userRole: auth.type === "user" ? (auth.role ?? "admin") : undefined,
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
}

function client(ctx: BaseContext) {
	return createRouterClient(externalAgentIdentityContractRouter, {
		context: ctx,
	});
}

function bootstrapM2m({
	scopes = READ_SCOPES,
	role = "admin",
	mcpServerUrl = RESOURCE,
} = {}) {
	return client(context({ type: "user", role })).createPrincipal({
		organizationId: ORG,
		key: "codex-m2m",
		displayName: "Codex M2M",
		credentialBindingType: "aih_m2m",
		mcpServerUrl,
		scopes,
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

function authorize(
	principalId: string,
	subjectToken: string,
	{
		organizationId = ORG,
		externalSessionKey = tuple.externalSessionKey,
		scopes = READ_SCOPES,
	} = {},
) {
	return client(
		context({ type: "service-binding", path: "authorizeWorkloadSession" }),
	).authorizeWorkloadSession({
		...tuple,
		organizationId,
		principalId,
		subjectToken,
		externalSessionKey,
		scopes,
	});
}

function issueCredential(
	input: {
		principalId: string;
		sessionId: string;
		scopes?: string[];
		mcpServerUrl?: string;
	},
	header: string,
	token: string,
	env = ENV,
) {
	const ctx = context(
		{ type: "service-binding", path: "issueMcpCredential" },
		env,
	);
	ctx.headers.set(header, token);
	return client(ctx).issueMcpCredential({
		organizationId: ORG,
		scopes: READ_SCOPES,
		mcpServerUrl: RESOURCE,
		...input,
	});
}

describe("external-agent M2M binding", () => {
	it("binds a new principal to its own AIH client and returns the secret once", async () => {
		const created = await bootstrapM2m({
			scopes: [...READ_SCOPES, "connections.execute"],
		});
		expect(created.credential).toEqual({
			clientId: BINDING.clientId,
			clientSecret: BINDING.clientSecret,
			tokenUrl: "https://api.descope.com/oauth2/v1/apps/token",
			resource: RESOURCE,
		});
		expect(created.metadata).toMatchObject({
			allowedScopes: READ_SCOPES,
		});
		expect(
			vi.mocked(createDescopeMcpServerClient).mock.calls[0]?.[1],
		).toMatchObject({
			mcpServerId: "resource",
			scopes: READ_SCOPES,
		});
		// The secret is handed back, never stored.
		expect(
			JSON.stringify(
				(
					await core.engine.query(
						"SELECT * FROM external_agent_principals WHERE id = $1",
						[created.id],
					)
				).rows[0],
			),
		).not.toContain(BINDING.clientSecret);
		expect(
			(
				await core.engine.query(
					"SELECT subject FROM principal_identities WHERE principal_id = $1",
					[created.id],
				)
			).rows[0],
		).toEqual({ subject: BINDING.clientId });
		expect(
			(await core.engine.query("SELECT count(*) AS n FROM api_keys")).rows[0],
		).toEqual({
			n: 1,
		});
	});

	it("refuses scopes the MCP server has not approved before minting a client", async () => {
		await expect(
			bootstrapM2m({ scopes: ["mcp:settings.admin"] }),
		).rejects.toThrow(/not approved|scope/i);
		expect(createDescopeMcpServerClient).not.toHaveBeenCalled();
	});

	it("requires owner or admin authority", async () => {
		await expect(bootstrapM2m({ role: "member" })).rejects.toThrow(
			/owner\/admin authority/,
		);
		expect(createDescopeMcpServerClient).not.toHaveBeenCalled();
	});

	it("opens a session for the principal's own token, within its ceiling, reusing a still-valid bearer", async () => {
		const created = await bootstrapM2m();
		const token = m2mToken();
		const authorized = await authorize(created.id, token);
		const reused = await authorize(created.id, token, {
			externalSessionKey: "codex:session-replay",
		});
		expect(reused.session.id).not.toBe(authorized.session.id);
		const verifyGrant = (result: typeof authorized) =>
			verifyExternalAgentWorkloadGrant(result.grantToken, {
				secret: ENV.SECRETS_MASTER_KEY,
				principalId: created.id,
				sessionId: result.session.id,
			});
		const grant = await verifyGrant(authorized);
		expect(grant.scopes).toEqual(READ_SCOPES);
		expect((await verifyGrant(reused)).exchangeId).toBe(grant.exchangeId);
		// Concurrent retries of the same session reopen it instead of conflicting.
		const retries = await Promise.all([
			authorize(created.id, token),
			authorize(created.id, token),
		]);
		expect(retries.map((retry) => retry.session.id)).toEqual([
			authorized.session.id,
			authorized.session.id,
		]);

		// Wider than the ceiling granted at bootstrap is refused.
		await expect(
			authorize(created.id, m2mToken({ jti: "jti-2" }), {
				externalSessionKey: "codex:session-wide",
				scopes: WRITE_SCOPES,
			}),
		).rejects.toThrow();
		expect(
			(
				await core.engine.query(
					"SELECT count(*) AS n FROM external_agent_sessions",
				)
			).rows[0],
		).toEqual({ n: 2 });
	});

	it("refuses invalid tokens, human tokens, and bindings from another client or tenant", async () => {
		const created = await bootstrapM2m();
		await expect(
			authorize(created.id, m2mToken({ client_id: "someone-elses-client" })),
		).rejects.toThrow(/does not match the bound principal/);
		await expect(
			authorize(
				created.id,
				m2mToken({ email: "person@example.test", sub: "user-1" }),
			),
		).rejects.toThrow(/not a client-credentials token/);
		vi.mocked(validateToken).mockRejectedValueOnce(new Error("bad signature"));
		await expect(authorize(created.id, "not-a-token")).rejects.toThrow(
			/invalid/,
		);
		await expect(
			authorize(created.id, m2mToken(), { organizationId: OTHER_ORG }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		// An API-key principal never accepts a bearer assertion.
		await expect(authorize(KEY_PRINCIPAL, m2mToken())).rejects.toThrow(
			/not an active workload identity/,
		);
		expect(
			(
				await core.engine.query(
					"SELECT count(*) AS n FROM external_agent_sessions",
				)
			).rows[0],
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
			await core.engine.query(
				"UPDATE external_agent_principals SET credential_binding_type = 'github_actions_oidc', credential_binding_id = $1, metadata = $2 WHERE id = $3",
				[
					SUBJECT,
					JSON.stringify({
						allowedScopes: READ_SCOPES,
						...(withFederation ? { workloadFederation: federation } : {}),
					}),
					created.id,
				],
			);
			return created.id;
		}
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
			[503, "SERVICE_UNAVAILABLE"],
			[401, "UNAUTHORIZED"],
		])("maps Descope exchange status %i to %s", async (status, code) => {
			const principalId = await githubPrincipal(true);
			vi.stubGlobal(
				"fetch",
				vi.fn().mockResolvedValue(new Response("", { status })),
			);
			await expect(
				authorize(principalId, githubToken(federation.clientId)),
			).rejects.toMatchObject({ code });
		});
	});

	it("drops a connection scope withdrawn after enrollment from the issued bearer", async () => {
		const scopes = [...READ_SCOPES, "connections.execute"];
		approveScopes(scopes);
		const created = await bootstrapM2m({ scopes });
		approveScopes(WRITE_SCOPES);
		const authorized = await authorize(created.id, m2mToken(), { scopes });
		const issued = await issueCredential(
			{ principalId: created.id, sessionId: authorized.session.id, scopes },
			"X-Tedix-External-Agent-Workload-Grant",
			authorized.grantToken,
		);
		const claims = await verifyExchangedToken(issued.accessToken, {
			secret: ENV.PLATFORM_SERVICE_TOKEN,
			audience: RESOURCE,
		});
		expect(claims.scopes).toEqual(READ_SCOPES);
		expect(issued.expiresIn).toBeLessThanOrEqual(300);
	});

	it("rotates the once-only credential when an approved enrollment repeats for the same key", async () => {
		const created = await bootstrapM2m();
		vi.mocked(createDescopeMcpServerClient).mockResolvedValueOnce(
			ROTATED_BINDING,
		);
		const reenrolled = await bootstrapM2m();
		expect(reenrolled).toMatchObject({
			id: created.id,
			credential: {
				clientId: ROTATED_BINDING.clientId,
				clientSecret: ROTATED_BINDING.clientSecret,
			},
		});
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
			(
				await core.engine.query(
					"SELECT subject, status FROM principal_identities WHERE principal_id = $1 ORDER BY subject",
					[created.id],
				)
			).rows,
		).toEqual([
			{ subject: BINDING.clientId, status: "revoked" },
			{ subject: ROTATED_BINDING.clientId, status: "active" },
		]);
		expect(
			(
				await core.engine.query(
					"SELECT credential_binding_id FROM external_agent_principals WHERE id = $1",
					[created.id],
				)
			).rows[0],
		).toEqual({ credential_binding_id: ROTATED_BINDING.id });
	});

	it("keeps re-enrollment successful and queues a superseded client that Descope failed to delete", async () => {
		const created = await bootstrapM2m();
		vi.mocked(createDescopeMcpServerClient).mockResolvedValueOnce(
			ROTATED_BINDING,
		);
		vi.mocked(deleteDescopeMcpServerClient).mockRejectedValueOnce(
			new Error("provider unavailable"),
		);
		vi.spyOn(console, "warn").mockImplementation(() => {});

		await bootstrapM2m();
		const params = { organizationId: ORG, principalId: created.id };
		const pending = [{ clientRecordId: BINDING.id, mcpServerId: "resource" }];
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
			bootstrapM2m({
				mcpServerUrl: "https://other-app.mcp.tedix.dev/mcp",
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
			(
				await core.engine.query(
					"SELECT status FROM principal_identities WHERE subject = $1",
					[BINDING.clientId],
				)
			).rows[0],
		).toEqual({ status: "revoked" });
		await expect(authorize(created.id, m2mToken())).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
});

describe("session token exchange canary", () => {
	async function openSession(
		principalId: string,
		externalSessionKey: string,
		env: CloudflareEnv,
	) {
		const authorized = await authorize(
			principalId,
			m2mToken({ jti: externalSessionKey }),
			{
				externalSessionKey,
			},
		);
		const sessionId = authorized.session.id;
		const issue = () =>
			issueCredential(
				{ principalId, sessionId },
				"X-Tedix-External-Agent-Workload-Grant",
				authorized.grantToken,
				env,
			);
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
			const params = {
				organizationId: ORG,
				principalId,
				sessionId,
				clientRecordId,
			};
			const rpc = client(ctx);
			return {
				revoke: () => rpc.revokeMcpCredential(params),
				resolve: () => rpc.resolveSessionAuth(params),
			};
		};
		return { sessionId, issue, gateway };
	}

	it("keeps sessions outside the cohort on the leased provider path: one client per session, reused, fenced by the lease", async () => {
		const created = await bootstrapM2m();
		vi.mocked(createDescopeMcpServerClient).mockResolvedValueOnce({
			id: "session-record",
			clientId: "session-client",
			clientSecret: "session-secret",
		});
		vi.mocked(exchangeAihClientCredentials).mockResolvedValue({
			accessToken: "provider-token",
			expiresIn: 300,
		});
		const session = await openSession(
			created.id,
			"codex:leased",
			OUTSIDE_COHORT,
		);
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
				scopes: READ_SCOPES,
				tags: expect.arrayContaining(identityTags),
			}),
		);

		vi.mocked(searchDescopeMcpServerClients).mockResolvedValue([
			{
				id: "session-record",
				clientId: "session-client",
				status: "verified",
				scopes: READ_SCOPES,
				tags: identityTags,
			},
		] as never);
		vi.mocked(getDescopeMcpServerClientSecret).mockResolvedValue(
			"session-secret",
		);
		const second = await session.issue();
		expect(second.clientRecordId).toBe("session-record");
		expect(
			(
				await core.engine.query(
					"SELECT client_record_id, client_id FROM external_agent_mcp_credentials WHERE session_id = $1",
					[session.sessionId],
				)
			).rows,
		).toEqual([
			{ client_record_id: "session-record", client_id: "session-client" },
		]);
		expect(
			(
				await core.engine.query(
					"SELECT count(*) AS n FROM external_agent_mcp_issuance_leases",
				)
			).rows[0],
		).toEqual({ n: 0 });

		// A live lease held by another issuer refuses without minting a client.
		const now = new Date().toISOString();
		await core.engine.query(
			"INSERT INTO external_agent_mcp_issuance_leases (id, organization_id, principal_id, session_id, mcp_server_id, owner_token, expires_at, created_at, updated_at) VALUES ($1, $2, $3, $4, 'resource', 'other-issuer', $5, $6, $7)",
			[
				"held-lease",
				ORG,
				created.id,
				session.sessionId,
				new Date(Date.now() + 60_000).toISOString(),
				now,
				now,
			],
		);
		await expect(session.issue()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(createDescopeMcpServerClient).toHaveBeenCalledTimes(2); // Binding plus one session client.
	});

	it("tries to delete a half-issued client and returns a sanitized bad gateway even if cleanup fails", async () => {
		const created = await bootstrapM2m();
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
		const session = await openSession(
			created.id,
			"codex:half-issued",
			OUTSIDE_COHORT,
		);
		vi.spyOn(console, "error").mockImplementation(() => {});
		await expect(session.issue()).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "External-agent MCP credential issuance failed",
		});
		expect(deleteDescopeMcpServerClient).toHaveBeenCalledWith(
			expect.anything(),
			{ id: "half-issued-record", mcpServerId: "resource" },
		);
	});

	it("exchanges for the cohort without a provider client, attributes each session, and refuses a revoked bearer while another session's survives", async () => {
		const created = await bootstrapM2m();
		const env = {
			...ENV,
			EXTERNAL_AGENT_TOKEN_EXCHANGE: `${OTHER_ORG}, ${ORG}/${created.id}`,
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
		const first = a.gateway(issuedA.clientRecordId);
		await expect(first.resolve()).resolves.toMatchObject({
			session: { id: a.sessionId },
		});
		await first.revoke();
		expect(deleteDescopeMcpServerClient).not.toHaveBeenCalled();
		// The signature still verifies; the live revocation row refuses the replay.
		await expect(first.resolve()).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			b.gateway(issuedB.clientRecordId).resolve(),
		).resolves.toMatchObject({
			session: { id: b.sessionId, principalId: created.id },
			credentialScopes: READ_SCOPES,
		});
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
		const rebind = (sessionId: string, scopes = READ_SCOPES) =>
			issueCredential(
				{ principalId: created.id, sessionId, scopes, mcpServerUrl: connect },
				"X-Tedix-External-Agent-Session-Bearer",
				source.accessToken,
				env,
			);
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

		await expect(rebind(a.sessionId, WRITE_SCOPES)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(rebind(b.sessionId)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await a.gateway(source.clientRecordId).revoke();
		await expect(rebind(a.sessionId)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});
});
