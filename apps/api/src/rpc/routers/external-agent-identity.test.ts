import type { DatabaseSync } from "node:sqlite";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { createRouterClient } from "@orpc/server";
import {
	createDescopeMcpServerClient,
	deleteDescopeMcpServerClient,
} from "@tedix/auth/aih-client";
import { loadDescopeMcpServer } from "@tedix/auth/aih-mcp-server";
import {
	federatedWorkloadCredentialId,
	issueExternalAgentWorkloadGrant,
} from "@tedix/auth/workload-identity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedUnchecked,
} from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import { createContext } from "../context";
import {
	forgetMcpServerClients,
	forgetMcpServerRegistrations,
} from "../../lib/provider-facts-cache";
import { externalAgentIdentityContractRouter } from "./external-agent-identity";
import { resolveExternalAgentMcpClientScopes } from "./external-agent-identity-policy";

vi.mock("@tedix/auth/aih-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/auth/aih-client")>()),
	createDescopeMcpServerClient: vi.fn(),
	deleteDescopeMcpServerClient: vi.fn(),
}));
vi.mock("@tedix/auth/aih-mcp-server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/auth/aih-mcp-server")>()),
	loadDescopeMcpServer: vi.fn(),
}));

const ORG = "00000000-0000-4000-8000-000000000001";
const SUBJECT = "00000000-0000-4000-8000-000000000010";
const SUBJECT_SESSION = "00000000-0000-4000-8000-000000000020";
const EXECUTION = "00000000-0000-4000-8000-000000000030";
const REVIEWER = "00000000-0000-4000-8000-000000000011";
const REVIEWER_SESSION = "00000000-0000-4000-8000-000000000021";
const WORK_ITEM = "00000000-0000-4000-8000-000000000090";
const T0 = "2026-07-20T00:00:00.000Z";
const CONTEXT = {
	taskFamily: "typescript-change",
	repositoryKey: "github:tedix/tedix",
	repositoryVersion: "sha:abc123",
	riskLevel: "high" as const,
	environment: "production",
};
const subject = {
	organizationId: ORG,
	principalId: SUBJECT,
	sessionId: SUBJECT_SESSION,
};
const reviewer = {
	organizationId: ORG,
	principalId: REVIEWER,
	sessionId: REVIEWER_SESSION,
};

function migrated(): DatabaseSync {
	const db = createMigratedSqlite({ foreignKeys: false });
	// Seed the Attempt directly; admission is outside this suite.
	db.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	return db;
}

let core: Awaited<ReturnType<typeof migratedCoreFixture>>;
const sql = (text: string, params: unknown[] = []) =>
	core.engine.query<Record<string, unknown>>(text, params);
const row = async (text: string, params: unknown[] = []) =>
	(await sql(text, params)).rows[0];

// Valid on both SQLite and Postgres, so the D1 replica case seeds the same rows.
function identitySeed(): string {
	let seed = "";
	for (const [id, key, session] of [
		[SUBJECT, "subject", SUBJECT_SESSION],
		[REVIEWER, "reviewer", REVIEWER_SESSION],
	])
		seed += `
			INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview, status)
			VALUES ('${key}-key', '${ORG}', '${key}', '${key}-key', '${key}', 'active');
			INSERT INTO external_agent_principals (id, organization_id, key, display_name, status,
			 credential_binding_type, credential_binding_id, created_by_type, created_by_id, metadata,
			 created_at, updated_at) VALUES ('${id}', '${ORG}', '${key}', '${key}', 'active', 'api_key',
			 '${key}-key', 'user', 'owner', '{}', '${T0}', '${T0}');
			INSERT INTO external_agent_sessions (id, organization_id, principal_id, external_session_key,
			 harness, harness_version, model_provider, model_id, model_version, identity_source, status,
			 credit_eligible, started_at, last_seen_at, metadata) VALUES ('${session}', '${ORG}', '${id}',
			 'codex:${key}', 'codex', '1', 'openai', 'gpt-5.6', '2026-07-20', 'explicit', 'active', true,
			 '${T0}', '${T0}', '{}');
			INSERT INTO external_agent_mcp_credentials (id, organization_id, principal_id, session_id,
			 client_record_id, mcp_server_id, mcp_server_url, status, issued_at, expires_at) VALUES
			 ('${key}-credential', '${ORG}', '${id}', '${session}', '${key}-client', 'resource',
			 'https://tedix-unified.mcp.tedix.dev/mcp', 'active', '${T0}', '2099-07-20T00:00:00.000Z');`;
	const metadata = JSON.stringify({
		reputationContext: CONTEXT,
		provenanceCertification: { source: "git_tie", verifier: "tedix" },
	});
	return `${seed}
		INSERT INTO work_attempts (id, work_item_id, org_id, executor_type, executor_id,
		 executor_session_id, external_session_key, runtime_state, attempt_number, started_at, heartbeat_at, version, metadata)
		 VALUES ('00000000-0000-4000-8000-000000000091', '${WORK_ITEM}', '${ORG}', 'external_agent',
		 '${SUBJECT}', '${SUBJECT_SESSION}', 'codex:subject', 'running', 1, '${T0}', '${T0}', 1, '{}');
		INSERT INTO external_agent_attributions (id, organization_id, principal_id, session_id,
		 target_type, target_id, role, metadata, occurred_at) VALUES ('${EXECUTION}', '${ORG}',
		 '${SUBJECT}', '${SUBJECT_SESSION}', 'commit', 'abc123', 'executor', '${metadata}',
		 '2026-07-20T00:01:00.000Z');`;
}

function context(
	auth:
		| { type: "user"; id: string; role?: string }
		| { type: "apikey"; id: string },
): BaseContext {
	return {
		authType: auth.type,
		apiKey:
			auth.type === "apikey"
				? { id: auth.id, name: "agent", organizationId: ORG, scopes: ["*"] }
				: undefined,
		user: auth.type === "user" ? ({ sub: auth.id } as never) : undefined,
		userRole: auth.type === "user" ? (auth.role ?? "admin") : undefined,
		organizationId: ORG,
		db: core.db,
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		rateLimiter: { limit: async () => ({ success: true }) } as RateLimit,
		url: new URL("https://api.tedix.test/rpc/external-agents"),
		waitUntil: () => {},
	} as unknown as BaseContext;
}

const user = (id: string, role?: string) => context({ type: "user", id, role });

function externalContext(
	principalId: string,
	sessionId: string,
	clientRecordId: string,
): BaseContext {
	const value = context({ type: "apikey", id: "unused" });
	value.authType = "service-binding";
	value.apiKey = undefined;
	value.headers = new Headers({
		"X-Service-Binding": "true",
		"X-Tedix-Caller-Type": "mcp-edge-external-agent",
		"X-Tedix-External-Agent-Principal-Id": principalId,
		"X-Tedix-External-Agent-Session-Id": sessionId,
		"X-Tedix-External-Agent-Client-Record-Id": clientRecordId,
		"X-Tedix-Org-Id": ORG,
	});
	value.url = new URL("https://api/rpc/externalAgentIdentity/endSession");
	return value;
}

const asReviewer = () =>
	externalContext(REVIEWER, REVIEWER_SESSION, "reviewer-client");
const asSubject = () =>
	externalContext(SUBJECT, SUBJECT_SESSION, "subject-client");

const rpc = (ctx: BaseContext) =>
	createRouterClient(externalAgentIdentityContractRouter, { context: ctx });

const credentialStatus = (clientRecordId: string) =>
	row(
		"SELECT status FROM external_agent_mcp_credentials WHERE client_record_id = $1",
		[clientRecordId],
	);

const finishSubjectAttempt = () =>
	sql(
		"UPDATE work_attempts SET runtime_state = 'finished', outcome = 'succeeded', finished_at = '2026-07-20T00:02:00.000Z', version = version + 1 WHERE executor_session_id = $1",
		[SUBJECT_SESSION],
	);

const zeroWork = (idempotencyKey: string) => ({
	idempotencyKey,
	reason: "The session never claimed board work.",
});

const review = (reviewerSessionId?: string) => ({
	organizationId: ORG,
	executionAttributionId: EXECUTION,
	...CONTEXT,
	outcome: "success" as const,
	score: 1,
	policyViolationSeverity: 0,
	reviewMethod: "independent-reproduction",
	evidenceRefs: ["artifact://review"],
	...(reviewerSessionId ? { reviewerSessionId } : {}),
});

beforeEach(async () => {
	vi.mocked(loadDescopeMcpServer).mockReset();
	forgetMcpServerRegistrations();
	forgetMcpServerClients();
	core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, ORG);
	// The Attempt's Work Item and admission are outside this suite.
	await seedUnchecked(core.engine, identitySeed());
});

describe("external-agent review API identity", () => {
	// D1 parity: replica sessions exist only on the D1 core store.
	it("rechecks a missing replica session on the primary before denying it", async () => {
		const sqlite = migrated();
		sqlite.exec(identitySeed());
		const replicaSqlite = migrated();
		const replica = createD1Facade(replicaSqlite);
		const primary = createD1Facade(sqlite);
		const withSession = vi.fn((constraint: string) =>
			constraint === "first-primary" ? primary : replica,
		);
		const request = new Request(
			"https://api.internal/rpc/externalAgentIdentity/resolveSessionAuth",
			{ method: "POST", headers: { "X-Service-Binding": "true" } },
		);
		const client = rpc(
			createContext(request, {
				DB: { withSession },
			} as unknown as CloudflareEnv),
		);
		const params = { ...subject, clientRecordId: "subject-client" };
		try {
			await expect(client.resolveSessionAuth(params)).resolves.toMatchObject({
				session: { id: SUBJECT_SESSION, status: "active" },
			});
			expect(withSession.mock.calls).toEqual([
				["first-unconstrained"],
				["first-primary"],
			]);
			sqlite
				.prepare(
					`INSERT INTO tenant_tool_policy_mount_revisions
					 (organization_id, root_app_id, mounted_tool_id, policy_id)
					 VALUES (?, 'root', 'tool', 'policy')`,
				)
				.run(ORG);
			await expect(
				client.resolveSessionAuth({
					...params,
					includeTenantPolicyPresence: true,
				}),
			).resolves.toMatchObject({ tenantPolicyFenced: true });
			await expect(
				client.resolveSessionAuth({
					...params,
					organizationId: "00000000-0000-4000-8000-000000000099",
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			sqlite.exec(
				"UPDATE external_agent_mcp_credentials SET status = 'revoked', revoked_at = '2026-07-20T00:02:00.000Z'",
			);
			await expect(client.resolveSessionAuth(params)).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
			expect(withSession).toHaveBeenCalledTimes(6);
		} finally {
			replicaSqlite.close();
			sqlite.close();
		}
	});

	it("derives a human reviewer from authenticated user identity", async () => {
		await expect(
			rpc(user("user-reviewer")).recordReview(review()),
		).resolves.toMatchObject({
			reviewerPrincipalType: "user",
			reviewerPrincipalId: "user-reviewer",
			reviewerSessionId: null,
		});
	});

	it("rejects review and session retirement by a non-governing member", async () => {
		const member = rpc(user("user-member", "member"));
		await expect(member.recordReview(review())).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			member.retireAbandonedSession({ ...reviewer, reason: "must fail" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("derives a bound external reviewer and rejects self-review", async () => {
		await expect(
			rpc(context({ type: "apikey", id: "reviewer-key" })).recordReview(
				review(REVIEWER_SESSION),
			),
		).resolves.toMatchObject({
			reviewerPrincipalType: "external_agent",
			reviewerPrincipalId: REVIEWER,
			reviewerSessionId: REVIEWER_SESSION,
		});
		await expect(
			rpc(context({ type: "apikey", id: "subject-key" })).recordReview(
				review(SUBJECT_SESSION),
			),
		).rejects.toThrow(/cannot review its own execution/);
	});
});

describe("external-agent knowledge lifecycle", () => {
	it("lets an org admin retire an abandoned zero-work session with audit", async () => {
		const result = await rpc(user("owner-admin")).retireAbandonedSession({
			...reviewer,
			reason: "Synthetic workflow lost its ephemeral credential.",
		});
		expect(result).toMatchObject({
			session: { id: REVIEWER_SESSION, status: "ended" },
			revokedCredentialCount: 1,
		});
		expect(await credentialStatus("reviewer-client")).toEqual({
			status: "revoked",
		});
		const audit = (await row(
			"SELECT actor_id, actor_type, action, resource_id, metadata FROM audit_events WHERE resource_id = $1",
			[REVIEWER_SESSION],
		))!;
		expect(audit).toMatchObject({
			actor_id: "owner-admin",
			actor_type: "user",
			action: "external_agent.session.retired_abandoned",
			resource_id: REVIEWER_SESSION,
		});
		expect(JSON.stringify(audit.metadata)).not.toContain("accessToken");
	});

	it("lets an org admin retire an abandoned session after terminal Work with an explicit disposition", async () => {
		await finishSubjectAttempt();
		const result = await rpc(user("owner-admin")).retireAbandonedSession({
			...subject,
			reason: "The credential holder was lost after execution settled.",
			workDisposition: {
				type: "no_handoff",
				idempotencyKey: "governed-retirement-work-v1",
				workItemId: WORK_ITEM,
				reason: "No reusable knowledge remained outside the Work evidence.",
			},
		});
		expect(result.session).toMatchObject({
			id: SUBJECT_SESSION,
			status: "ended",
			metadata: { knowledgeLifecycle: { disposition: { type: "no_handoff" } } },
		});
	});

	it("reconciles an active credential left behind for an already-ended session", async () => {
		await rpc(asReviewer()).endSession({
			...reviewer,
			zeroWorkDisposition: zeroWork("ended-before-recovery-v1"),
		});
		await sql(
			"UPDATE external_agent_mcp_credentials SET status = 'active', revoked_at = NULL WHERE client_record_id = $1",
			["reviewer-client"],
		);
		const result = await rpc(user("owner-admin")).retireAbandonedSession({
			...reviewer,
			reason: "Reconcile a credential left active after partial teardown.",
		});
		expect(result).toMatchObject({
			session: { id: REVIEWER_SESSION, status: "ended" },
			revokedCredentialCount: 1,
		});
		expect(await credentialStatus("reviewer-client")).toEqual({
			status: "revoked",
		});
	});

	it("atomically ends a session with an explicit zero-work disposition", async () => {
		const ended = await rpc(asReviewer()).endSession({
			...reviewer,
			zeroWorkDisposition: zeroWork("diagnostic-session-v1"),
		});
		expect(ended).toMatchObject({
			status: "ended",
			id: REVIEWER_SESSION,
			metadata: {
				knowledgeLifecycle: {
					disposition: {
						type: "zero_work",
						idempotencyKey: "diagnostic-session-v1",
					},
				},
			},
		});
		expect(await credentialStatus("reviewer-client")).toEqual({
			status: "revoked",
		});
	});

	it("rejects zero-work close after the session owned board work", async () => {
		await expect(
			rpc(asSubject()).endSession({
				...subject,
				zeroWorkDisposition: zeroWork("invalid-zero-work-v1"),
			}),
		).rejects.toThrow(/invalid after.*owned a Work Item attempt/i);
	});

	it("gates session end on an idempotent final disposition", async () => {
		const client = rpc(asSubject());
		await client.recordKnowledgeCheckpoint({
			...subject,
			idempotencyKey: "checkpoint-v1",
			workItemId: WORK_ITEM,
			summary: "Captured the relevant evidence.",
			evidenceRefs: ["artifact://research"],
		});
		await expect(client.endSession(subject)).rejects.toThrow(
			/cannot end until it records/i,
		);
		await client.recordKnowledgeDisposition({
			...subject,
			type: "no_handoff",
			idempotencyKey: "finish-v1",
			workItemId: WORK_ITEM,
			reason: "The checkpoint contains no reusable organizational knowledge.",
		});
		await finishSubjectAttempt();
		await expect(client.endSession(subject)).resolves.toMatchObject({
			status: "ended",
			id: SUBJECT_SESSION,
		});
	});

	it.each([
		"owner OAuth",
		"wrong organization",
		"wrong principal",
		"wrong session",
		"missing client",
		"malformed client",
	])(
		"rejects self teardown with %s before ending or revoking",
		async (scenario) => {
			const ctx =
				scenario === "owner OAuth" ? user("owner-admin") : asReviewer();
			if (scenario === "missing client")
				ctx.headers.delete("X-Tedix-External-Agent-Client-Record-Id");
			if (scenario === "malformed client")
				ctx.headers.set(
					"X-Tedix-External-Agent-Client-Record-Id",
					"invalid/client",
				);
			await expect(
				rpc(ctx).endSession({
					organizationId:
						scenario === "wrong organization"
							? "00000000-0000-4000-8000-000000000099"
							: ORG,
					principalId: scenario === "wrong principal" ? SUBJECT : REVIEWER,
					sessionId:
						scenario === "wrong session" ? SUBJECT_SESSION : REVIEWER_SESSION,
					zeroWorkDisposition: zeroWork("must-not-end"),
				}),
			).rejects.toMatchObject({
				code: scenario.endsWith("client") ? "UNAUTHORIZED" : "FORBIDDEN",
			});
			expect(
				await row("SELECT status FROM external_agent_sessions WHERE id = $1", [
					REVIEWER_SESSION,
				]),
			).toEqual({ status: "active" });
			expect(await credentialStatus("reviewer-client")).toEqual({
				status: "active",
			});
		},
	);

	it("rejects lifecycle calls whose tuple does not match the gateway identity", async () => {
		await expect(
			rpc(asReviewer()).recordKnowledgeCheckpoint({
				...subject,
				idempotencyKey: "mismatch",
				workItemId: WORK_ITEM,
				summary: "must not be written",
				evidenceRefs: [],
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("external-agent MCP client scopes", () => {
	it("returns exactly the approved requested scopes and rejects the rest", () => {
		const observe = { name: "mcp:observe" };
		for (const scope of ["platform:admin", "mcp:skills"])
			expect(
				resolveExternalAgentMcpClientScopes([scope], {
					connectionsScopes: [observe, { name: scope }],
				}),
			).toEqual([scope]);
		expect(() =>
			resolveExternalAgentMcpClientScopes(["platform:admin"], {
				permissionsScopes: [],
				attributesScopes: [],
				connectionsScopes: [{ name: "mcp:skills" }, { name: "mcp:observe" }],
			}),
		).toThrow("not approved by the target resource");
	});
});

describe("federated workload credentials", () => {
	const resource = "https://tedix-unified.mcp.tedix.dev/mcp";
	const config = {
		clientId: "shared-client",
		resource,
		repository: "example/project",
		ref: "refs/heads/main",
		workflowRef: "example/project/.github/workflows/ci.yml@refs/heads/main",
	};
	async function fixture() {
		const metadata = {
			allowedScopes: ["mcp:work.read"],
			workloadFederation: config,
		};
		await sql(
			"UPDATE external_agent_principals SET credential_binding_type = 'github_actions_oidc', metadata = $1 WHERE id = $2",
			[JSON.stringify(metadata), SUBJECT],
		);
		const ctx = externalContext(SUBJECT, SUBJECT_SESSION, "unused");
		ctx.env = {
			ENVIRONMENT: "test",
			DESCOPE_PROJECT_ID: "Ptest",
			DESCOPE_MANAGEMENT_KEY: "fixture-key",
			SECRETS_MASTER_KEY: "fixture-only-secret",
		} as CloudflareEnv;
		vi.spyOn(ctx.db.query.apps, "findFirst").mockResolvedValue({
			metadata: { mcpConfig: { descopeResourceId: "resource" } },
		} as never);
		vi.mocked(loadDescopeMcpServer).mockResolvedValue({
			approvedScopes: { connectionsScopes: [{ name: "mcp:work.read" }] },
		} as never);
		const expiresAt = Math.floor(Date.now() / 1000) + 120;
		const accessToken = `${btoa(JSON.stringify({ alg: "RS256" }))}.${btoa(
			JSON.stringify({ scope: "mcp:work.read", exp: expiresAt, iss: "Ptest" }),
		)}.fixture-signature`;
		const grant = await issueExternalAgentWorkloadGrant({
			...subject,
			exchangeId: "exchange-1",
			scopes: ["mcp:work.read"],
			expiresAt: Math.floor(Date.now() / 1000) + 60,
			secret: ctx.env.SECRETS_MASTER_KEY,
			federation: {
				accessToken,
				clientId: config.clientId,
				resource,
				expiresAt,
			},
		});
		ctx.headers.set("X-Tedix-External-Agent-Workload-Grant", grant);
		const client = rpc(ctx);
		const issue = () =>
			client.issueMcpCredential({
				...subject,
				scopes: ["mcp:work.read"],
				mcpServerUrl: resource,
			});
		const resolve = (clientRecordId: string, overrides = {}) =>
			client.resolveFederatedSessionAuth({
				clientRecordId,
				mcpServerId: "resource",
				clientId: config.clientId,
				...overrides,
			});
		return { client, ctx, accessToken, issue, resolve };
	}
	const unauthorized = { code: "UNAUTHORIZED" };

	it("publishes a session-bound bearer without creating a client or taking a lease", async () => {
		vi.mocked(createDescopeMcpServerClient).mockClear();
		const { accessToken, issue, resolve } = await fixture();
		const result = await issue();
		expect(result.accessToken).toBe(accessToken);
		expect(result.clientRecordId).toBe(
			await federatedWorkloadCredentialId(accessToken),
		);
		expect(createDescopeMcpServerClient).not.toHaveBeenCalled();
		expect(
			await row(
				"SELECT count(*)::int AS n FROM external_agent_mcp_issuance_leases",
			),
		).toEqual({ n: 0 });
		const id = result.clientRecordId;
		expect((await resolve(id)).session.id).toBe(SUBJECT_SESSION);
		await expect(
			resolve(id, { mcpServerId: "wrong-resource" }),
		).rejects.toMatchObject(unauthorized);
		await expect(
			resolve(id, { clientId: "wrong-client" }),
		).rejects.toMatchObject(unauthorized);
		await sql(
			"UPDATE external_agent_sessions SET status = 'ended', ended_at = '2026-07-20T00:02:00.000Z' WHERE id = $1",
			[SUBJECT_SESSION],
		);
		await expect(resolve(id)).rejects.toMatchObject(unauthorized);
	});

	it("revokes only the bearer ledger entry, leaving the shared client intact", async () => {
		const { client, ctx, issue, resolve } = await fixture();
		const result = await issue();
		const otherCredentialId = await federatedWorkloadCredentialId(
			"other-session-token",
		);
		await sql(
			"UPDATE external_agent_principals SET credential_binding_type = 'github_actions_oidc', metadata = (SELECT metadata FROM external_agent_principals WHERE id = $1) WHERE id = $2",
			[SUBJECT, REVIEWER],
		);
		await sql(
			"UPDATE external_agent_mcp_credentials SET client_record_id = $1 WHERE session_id = $2",
			[otherCredentialId, REVIEWER_SESSION],
		);
		ctx.headers.set(
			"X-Tedix-External-Agent-Client-Record-Id",
			result.clientRecordId,
		);
		vi.mocked(deleteDescopeMcpServerClient).mockClear();
		await client.revokeMcpCredential({
			...subject,
			clientRecordId: result.clientRecordId,
		});
		expect(deleteDescopeMcpServerClient).not.toHaveBeenCalled();
		expect((await resolve(otherCredentialId)).session.id).toBe(
			REVIEWER_SESSION,
		);
		await expect(resolve(result.clientRecordId)).rejects.toMatchObject(
			unauthorized,
		);
	});

	it.each([
		"UPDATE external_agent_principals SET status = 'suspended' WHERE id = $1",
		"UPDATE external_agent_principals SET metadata = '{}' WHERE id = $1",
	])(
		"rejects a credential when live principal authority changes: %s",
		async (statement) => {
			const { issue, resolve } = await fixture();
			const issued = await issue();
			await sql(statement, [SUBJECT]);
			await expect(resolve(issued.clientRecordId)).rejects.toMatchObject(
				unauthorized,
			);
		},
	);

	it("requires the trusted edge to resolve bearer hashes", async () => {
		const { ctx } = await fixture();
		ctx.authType = "user";
		ctx.user = { sub: "owner" } as never;
		ctx.headers = new Headers();
		await expect(
			rpc(ctx).resolveFederatedSessionAuth({
				clientRecordId: `wif:${"a".repeat(64)}`,
				mcpServerId: "resource",
				clientId: config.clientId,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
