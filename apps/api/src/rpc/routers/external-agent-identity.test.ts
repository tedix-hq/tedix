import type { DatabaseSync } from "node:sqlite";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { createRouterClient } from "@orpc/server";
import {
	createDescopeMcpServerClient,
	deleteDescopeMcpServerClient,
	loadDescopeMcpServer,
} from "@tedix/auth/aih-client";
import {
	federatedWorkloadCredentialId,
	issueExternalAgentWorkloadGrant,
} from "@tedix/auth/workload-identity";
import { createDbClient } from "@tedix/db/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { createContext } from "../context";
import {
	forgetMcpServerClients,
	forgetMcpServerRegistrations,
} from "../../lib/provider-facts-cache";
import {
	externalAgentIdentityContractRouter,
	resolveExternalAgentMcpClientScopes,
} from "./external-agent-identity";

vi.mock("@tedix/auth/aih-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/auth/aih-client")>()),
	loadDescopeMcpServer: vi.fn(),
	createDescopeMcpServerClient: vi.fn(),
	deleteDescopeMcpServerClient: vi.fn(),
}));

const ORG = "00000000-0000-4000-8000-000000000001";
const SUBJECT = "00000000-0000-4000-8000-000000000010";
const SUBJECT_SESSION = "00000000-0000-4000-8000-000000000020";
const EXECUTION = "00000000-0000-4000-8000-000000000030";
const REVIEWER = "00000000-0000-4000-8000-000000000011";
const REVIEWER_SESSION = "00000000-0000-4000-8000-000000000021";
const CONTEXT = {
	taskFamily: "typescript-change",
	repositoryKey: "github:tedix/tedix",
	repositoryVersion: "sha:abc123",
	riskLevel: "high" as const,
	environment: "production",
};

function migrated(): DatabaseSync {
	const db = createMigratedSqlite({ foreignKeys: false });
	// Seed the Attempt directly; admission is outside this suite.
	db.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	return db;
}

let sqlite: DatabaseSync;

function seedIdentity(): void {
	const insertPrincipal = sqlite.prepare(`INSERT INTO external_agent_principals
		(id, organization_id, key, display_name, status, credential_binding_type,
		 credential_binding_id, created_by_type, created_by_id, metadata, created_at,
		 updated_at) VALUES (?, ?, ?, ?, 'active', 'api_key', ?, 'user', 'owner',
		 '{}', '2026-07-20T00:00:00.000Z', '2026-07-20T00:00:00.000Z')`);
	for (const id of ["subject-key", "reviewer-key"])
		sqlite
			.prepare(
				"INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview, status) VALUES (?1, ?2, ?1, ?1, ?1, 'active')",
			)
			.run(id, ORG);
	insertPrincipal.run(SUBJECT, ORG, "subject", "Subject", "subject-key");
	insertPrincipal.run(REVIEWER, ORG, "reviewer", "Reviewer", "reviewer-key");
	const insertSession = sqlite.prepare(`INSERT INTO external_agent_sessions
		(id, organization_id, principal_id, external_session_key, harness,
		 harness_version, model_provider, model_id, model_version, identity_source,
		 status, credit_eligible, started_at, last_seen_at, metadata)
		 VALUES (?, ?, ?, ?, 'codex', '1', 'openai', 'gpt-5.6', '2026-07-20',
		 'explicit', 'active', 1, '2026-07-20T00:00:00.000Z',
		 '2026-07-20T00:00:00.000Z', '{}')`);
	insertSession.run(SUBJECT_SESSION, ORG, SUBJECT, "codex:subject");
	insertSession.run(REVIEWER_SESSION, ORG, REVIEWER, "codex:reviewer");
	const insertCredential =
		sqlite.prepare(`INSERT INTO external_agent_mcp_credentials
		(id, organization_id, principal_id, session_id, client_record_id,
		 mcp_server_id, mcp_server_url, status, issued_at, expires_at)
		 VALUES (?, ?, ?, ?, ?, 'resource', 'https://tedix-unified.mcp.tedix.dev/mcp',
		 'active', '2026-07-20T00:00:00.000Z', '2099-07-20T00:00:00.000Z')`);
	insertCredential.run(
		"subject-credential",
		ORG,
		SUBJECT,
		SUBJECT_SESSION,
		"subject-client",
	);
	insertCredential.run(
		"reviewer-credential",
		ORG,
		REVIEWER,
		REVIEWER_SESSION,
		"reviewer-client",
	);
	sqlite
		.prepare(
			`INSERT INTO work_attempts
			 (id, work_item_id, org_id, executor_type, executor_id,
			  executor_session_id, runtime_state, attempt_number, started_at, heartbeat_at, version, metadata)
			 VALUES (?, ?, ?, 'external_agent', ?, ?, 'running', 1,
			  '2026-07-20T00:00:00.000Z', '2026-07-20T00:00:00.000Z', 1, '{}')`,
		)
		.run(
			"00000000-0000-4000-8000-000000000091",
			"00000000-0000-4000-8000-000000000090",
			ORG,
			SUBJECT,
			SUBJECT_SESSION,
		);
	sqlite
		.prepare(`INSERT INTO external_agent_attributions
			(id, organization_id, principal_id, session_id, target_type, target_id,
			 role, metadata, occurred_at)
			VALUES (?, ?, ?, ?, 'commit', 'abc123', 'executor', ?,
			 '2026-07-20T00:01:00.000Z')`)
		.run(
			EXECUTION,
			ORG,
			SUBJECT,
			SUBJECT_SESSION,
			JSON.stringify({
				reputationContext: CONTEXT,
				provenanceCertification: {
					source: "git_tie",
					verifier: "tedix",
				},
			}),
		);
}

function context(
	auth: { type: "user"; id: string } | { type: "apikey"; id: string },
): BaseContext {
	return {
		authType: auth.type,
		apiKey:
			auth.type === "apikey"
				? { id: auth.id, name: "agent", organizationId: ORG, scopes: ["*"] }
				: undefined,
		user: auth.type === "user" ? ({ sub: auth.id } as never) : undefined,
		userRole: auth.type === "user" ? "admin" : undefined,
		organizationId: ORG,
		db: createDbClient(createD1Facade(sqlite)) as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		rateLimiter: { limit: async () => ({ success: true }) } as RateLimit,
		url: new URL("https://api.tedix.test/rpc/external-agents"),
		waitUntil: () => {},
	} as unknown as BaseContext;
}

function input() {
	return {
		organizationId: ORG,
		executionAttributionId: EXECUTION,
		...CONTEXT,
		outcome: "success" as const,
		score: 1,
		policyViolationSeverity: 0,
		reviewMethod: "independent-reproduction",
		evidenceRefs: ["artifact://review"],
	};
}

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

beforeEach(() => {
	vi.mocked(loadDescopeMcpServer).mockReset();
	forgetMcpServerRegistrations();
	forgetMcpServerClients();
	sqlite = migrated();
	seedIdentity();
});

describe("external-agent review API identity", () => {
	it("rechecks a missing replica session on the primary before denying it", async () => {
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
		const client = createRouterClient(externalAgentIdentityContractRouter, {
			context: {
				...createContext(request, {
					DB: { withSession },
				} as unknown as CloudflareEnv),
				organizationId: ORG,
			},
		});
		const params = {
			organizationId: ORG,
			principalId: SUBJECT,
			sessionId: SUBJECT_SESSION,
			clientRecordId: "subject-client",
		};
		try {
			await expect(client.resolveSessionAuth(params)).resolves.toMatchObject({
				session: { id: SUBJECT_SESSION, status: "active" },
			});
			expect(withSession.mock.calls).toEqual([
				["first-unconstrained"],
				["first-primary"],
			]);
			sqlite.exec(
				"UPDATE external_agent_mcp_credentials SET status = 'revoked', revoked_at = '2026-07-20T00:02:00.000Z'",
			);
			await expect(client.resolveSessionAuth(params)).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
			expect(withSession).toHaveBeenCalledTimes(3);
		} finally {
			replicaSqlite.close();
		}
	});

	it("derives a human reviewer from authenticated user identity", async () => {
		const client = createRouterClient(externalAgentIdentityContractRouter, {
			context: context({ type: "user", id: "user-reviewer" }),
		});
		const review = await client.recordReview(input());
		expect(review).toMatchObject({
			reviewerPrincipalType: "user",
			reviewerPrincipalId: "user-reviewer",
			reviewerSessionId: null,
		});
	});

	it("rejects a non-governing human reviewer", async () => {
		const memberContext = context({ type: "user", id: "user-member" });
		memberContext.userRole = "member";
		const client = createRouterClient(externalAgentIdentityContractRouter, {
			context: memberContext,
		});
		await expect(client.recordReview(input())).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("derives a bound external reviewer and rejects self-review", async () => {
		const reviewerClient = createRouterClient(
			externalAgentIdentityContractRouter,
			{
				context: context({ type: "apikey", id: "reviewer-key" }),
			},
		);
		const review = await reviewerClient.recordReview({
			...input(),
			reviewerSessionId: REVIEWER_SESSION,
		});
		expect(review).toMatchObject({
			reviewerPrincipalType: "external_agent",
			reviewerPrincipalId: REVIEWER,
			reviewerSessionId: REVIEWER_SESSION,
		});

		const subjectClient = createRouterClient(
			externalAgentIdentityContractRouter,
			{
				context: context({ type: "apikey", id: "subject-key" }),
			},
		);
		await expect(
			subjectClient.recordReview({
				...input(),
				reviewerSessionId: SUBJECT_SESSION,
			}),
		).rejects.toThrow(/cannot review its own execution/);
	});
});

describe("external-agent knowledge lifecycle", () => {
	it("lets an org admin retire an abandoned zero-work session with audit", async () => {
		const client = createRouterClient(externalAgentIdentityContractRouter, {
			context: context({ type: "user", id: "owner-admin" }),
		});
		const result = await client.retireAbandonedSession({
			organizationId: ORG,
			principalId: REVIEWER,
			sessionId: REVIEWER_SESSION,
			reason: "Synthetic workflow lost its ephemeral credential.",
		});
		expect(result).toMatchObject({
			session: { id: REVIEWER_SESSION, status: "ended" },
			revokedCredentialCount: 1,
		});
		expect(
			sqlite
				.prepare(
					"SELECT status FROM external_agent_mcp_credentials WHERE client_record_id = ?",
				)
				.get("reviewer-client"),
		).toEqual({ status: "revoked" });
		const audit = sqlite
			.prepare(
				"SELECT actor_id, actor_type, action, resource_id, metadata FROM audit_events WHERE resource_id = ?",
			)
			.get(REVIEWER_SESSION) as Record<string, unknown>;
		expect(audit).toMatchObject({
			actor_id: "owner-admin",
			actor_type: "user",
			action: "external_agent.session.retired_abandoned",
			resource_id: REVIEWER_SESSION,
		});
		expect(String(audit.metadata)).not.toContain("accessToken");
	});

	it("lets an org admin retire an abandoned session after terminal Work with an explicit disposition", async () => {
		sqlite
			.prepare(
				"UPDATE work_attempts SET runtime_state = 'finished', outcome = 'succeeded', finished_at = ?, version = version + 1 WHERE executor_session_id = ?",
			)
			.run("2026-07-20T00:02:00.000Z", SUBJECT_SESSION);
		const client = createRouterClient(externalAgentIdentityContractRouter, {
			context: context({ type: "user", id: "owner-admin" }),
		});
		const result = await client.retireAbandonedSession({
			organizationId: ORG,
			principalId: SUBJECT,
			sessionId: SUBJECT_SESSION,
			reason: "The credential holder was lost after execution settled.",
			workDisposition: {
				type: "no_handoff",
				idempotencyKey: "governed-retirement-work-v1",
				workItemId: "00000000-0000-4000-8000-000000000090",
				reason: "No reusable knowledge remained outside the Work evidence.",
			},
		});

		expect(result.session).toMatchObject({
			id: SUBJECT_SESSION,
			status: "ended",
			metadata: {
				knowledgeLifecycle: {
					disposition: { type: "no_handoff" },
				},
			},
		});
	});

	it("reconciles an active credential left behind for an already-ended session", async () => {
		const subjectClient = createRouterClient(
			externalAgentIdentityContractRouter,
			{
				context: externalContext(REVIEWER, REVIEWER_SESSION, "reviewer-client"),
			},
		);
		await subjectClient.endSession({
			organizationId: ORG,
			principalId: REVIEWER,
			sessionId: REVIEWER_SESSION,
			zeroWorkDisposition: {
				idempotencyKey: "ended-before-recovery-v1",
				reason: "Synthetic self-teardown completed before credential cleanup.",
			},
		});
		sqlite
			.prepare(
				"UPDATE external_agent_mcp_credentials SET status = 'active', revoked_at = NULL WHERE client_record_id = ?",
			)
			.run("reviewer-client");

		const adminClient = createRouterClient(
			externalAgentIdentityContractRouter,
			{
				context: context({ type: "user", id: "owner-admin" }),
			},
		);
		const result = await adminClient.retireAbandonedSession({
			organizationId: ORG,
			principalId: REVIEWER,
			sessionId: REVIEWER_SESSION,
			reason: "Reconcile a credential left active after partial teardown.",
		});

		expect(result).toMatchObject({
			session: { id: REVIEWER_SESSION, status: "ended" },
			revokedCredentialCount: 1,
		});
		expect(
			sqlite
				.prepare(
					"SELECT status FROM external_agent_mcp_credentials WHERE client_record_id = ?",
				)
				.get("reviewer-client"),
		).toEqual({ status: "revoked" });
	});

	it("rejects abandoned-session retirement without governance authority", async () => {
		const member = context({ type: "user", id: "member" });
		member.userRole = "member";
		const client = createRouterClient(externalAgentIdentityContractRouter, {
			context: member,
		});
		await expect(
			client.retireAbandonedSession({
				organizationId: ORG,
				principalId: REVIEWER,
				sessionId: REVIEWER_SESSION,
				reason: "must fail",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("atomically ends a session with an explicit zero-work disposition", async () => {
		const client = createRouterClient(externalAgentIdentityContractRouter, {
			context: externalContext(REVIEWER, REVIEWER_SESSION, "reviewer-client"),
		});
		const ended = await client.endSession({
			organizationId: ORG,
			principalId: REVIEWER,
			sessionId: REVIEWER_SESSION,
			zeroWorkDisposition: {
				idempotencyKey: "diagnostic-session-v1",
				reason: "The diagnostic session never claimed board work.",
			},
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
		expect(
			sqlite
				.prepare(
					"SELECT status FROM external_agent_mcp_credentials WHERE client_record_id = ?",
				)
				.get("reviewer-client"),
		).toEqual({ status: "revoked" });
	});

	it("rejects zero-work close after the session owned board work", async () => {
		const client = createRouterClient(externalAgentIdentityContractRouter, {
			context: externalContext(SUBJECT, SUBJECT_SESSION, "subject-client"),
		});
		await expect(
			client.endSession({
				organizationId: ORG,
				principalId: SUBJECT,
				sessionId: SUBJECT_SESSION,
				zeroWorkDisposition: {
					idempotencyKey: "invalid-zero-work-v1",
					reason: "This must not erase the Work Item attribution requirement.",
				},
			}),
		).rejects.toThrow(/invalid after.*owned a Work Item attempt/i);
	});

	it("gates session end on an idempotent final disposition", async () => {
		const client = createRouterClient(externalAgentIdentityContractRouter, {
			context: externalContext(SUBJECT, SUBJECT_SESSION, "subject-client"),
		});
		const workItemId = "00000000-0000-4000-8000-000000000090";
		const checkpoint = await client.recordKnowledgeCheckpoint({
			organizationId: ORG,
			principalId: SUBJECT,
			sessionId: SUBJECT_SESSION,
			idempotencyKey: "checkpoint-v1",
			workItemId,
			summary: "Captured the relevant evidence.",
			evidenceRefs: ["artifact://research"],
		});
		expect(checkpoint).toMatchObject({
			idempotencyKey: "checkpoint-v1",
			workItemId,
		});
		await expect(
			client.endSession({
				organizationId: ORG,
				principalId: SUBJECT,
				sessionId: SUBJECT_SESSION,
			}),
		).rejects.toThrow(/cannot end until it records/i);
		await client.recordKnowledgeDisposition({
			organizationId: ORG,
			principalId: SUBJECT,
			sessionId: SUBJECT_SESSION,
			type: "no_handoff",
			idempotencyKey: "finish-v1",
			workItemId,
			reason: "The checkpoint contains no reusable organizational knowledge.",
		});
		sqlite
			.prepare(
				"UPDATE work_attempts SET runtime_state = 'finished', outcome = 'succeeded', finished_at = '2026-07-20T00:05:00.000Z', version = version + 1 WHERE executor_session_id = ?",
			)
			.run(SUBJECT_SESSION);
		const ended = await client.endSession({
			organizationId: ORG,
			principalId: SUBJECT,
			sessionId: SUBJECT_SESSION,
		});
		expect(ended).toMatchObject({ status: "ended", id: SUBJECT_SESSION });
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
				scenario === "owner OAuth"
					? context({ type: "user", id: "owner-admin" })
					: externalContext(REVIEWER, REVIEWER_SESSION, "reviewer-client");
			if (scenario === "missing client")
				ctx.headers.delete("X-Tedix-External-Agent-Client-Record-Id");
			if (scenario === "malformed client")
				ctx.headers.set(
					"X-Tedix-External-Agent-Client-Record-Id",
					"invalid/client",
				);
			const client = createRouterClient(externalAgentIdentityContractRouter, {
				context: ctx,
			});
			await expect(
				client.endSession({
					organizationId:
						scenario === "wrong organization"
							? "00000000-0000-4000-8000-000000000099"
							: ORG,
					principalId: scenario === "wrong principal" ? SUBJECT : REVIEWER,
					sessionId:
						scenario === "wrong session" ? SUBJECT_SESSION : REVIEWER_SESSION,
					zeroWorkDisposition: {
						idempotencyKey: "must-not-end",
						reason: "Diagnostic isolation.",
					},
				}),
			).rejects.toMatchObject({
				code: scenario.endsWith("client") ? "UNAUTHORIZED" : "FORBIDDEN",
			});
			expect(
				sqlite
					.prepare("SELECT status FROM external_agent_sessions WHERE id = ?")
					.get(REVIEWER_SESSION),
			).toEqual({ status: "active" });
			expect(
				sqlite
					.prepare(
						"SELECT status FROM external_agent_mcp_credentials WHERE client_record_id = ?",
					)
					.get("reviewer-client"),
			).toEqual({ status: "active" });
		},
	);

	it("rejects lifecycle calls whose tuple does not match the gateway identity", async () => {
		const client = createRouterClient(externalAgentIdentityContractRouter, {
			context: externalContext(REVIEWER, REVIEWER_SESSION, "reviewer-client"),
		});
		await expect(
			client.recordKnowledgeCheckpoint({
				organizationId: ORG,
				principalId: SUBJECT,
				sessionId: SUBJECT_SESSION,
				idempotencyKey: "mismatch",
				workItemId: "00000000-0000-4000-8000-000000000090",
				summary: "must not be written",
				evidenceRefs: [],
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("external-agent MCP client scopes", () => {
	it.each(["mcp:work.write", "platform:admin"])(
		"rejects API-key request %s outside the principal ceiling before provider issuance",
		async (scope) => {
			sqlite
				.prepare(
					"UPDATE external_agent_principals SET metadata = ? WHERE id = ?",
				)
				.run(
					JSON.stringify({
						platform: "codex-cloud",
						allowedScopes: ["mcp:work.read"],
					}),
					SUBJECT,
				);
			vi.mocked(loadDescopeMcpServer).mockResolvedValue({
				approvedScopes: { connectionsScopes: [{ name: scope }] },
			} as never);
			const client = createRouterClient(externalAgentIdentityContractRouter, {
				context: context({ type: "apikey", id: "subject-key" }),
			});
			await expect(
				client.issueMcpCredential({
					organizationId: ORG,
					principalId: SUBJECT,
					sessionId: SUBJECT_SESSION,
					mcpServerUrl: "https://example.mcp.tedix.dev/mcp",
					scopes: [scope],
				}),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: expect.stringContaining("allowedScopes"),
			});
			expect(createDescopeMcpServerClient).not.toHaveBeenCalled();
		},
	);

	it("allows a scope within the ceiling to reach the resource approval gate", async () => {
		sqlite
			.prepare("UPDATE external_agent_principals SET metadata = ? WHERE id = ?")
			.run(
				JSON.stringify({
					platform: "codex-cloud",
					allowedScopes: ["mcp:work.read"],
				}),
				SUBJECT,
			);
		const ctx = context({ type: "apikey", id: "subject-key" });
		ctx.env = {
			ENVIRONMENT: "test",
			DESCOPE_PROJECT_ID: "test-project",
			DESCOPE_MANAGEMENT_KEY: "test-key",
		} as CloudflareEnv;
		vi.spyOn(ctx.db.query.apps, "findFirst").mockResolvedValue({
			metadata: { mcpConfig: { descopeResourceId: "resource" } },
		} as never);
		vi.mocked(loadDescopeMcpServer).mockResolvedValue({
			approvedScopes: { connectionsScopes: [] },
		} as never);
		const client = createRouterClient(externalAgentIdentityContractRouter, {
			context: ctx,
		});
		await expect(
			client.issueMcpCredential({
				organizationId: ORG,
				principalId: SUBJECT,
				sessionId: SUBJECT_SESSION,
				mcpServerUrl: "https://example.mcp.tedix.dev/mcp",
				scopes: ["mcp:work.read"],
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("not approved by the target resource"),
		});
		expect(loadDescopeMcpServer).toHaveBeenCalled();
	});
	it("refuses a cloud enrollment with no ceiling", async () => {
		sqlite
			.prepare("UPDATE external_agent_principals SET metadata = ? WHERE id = ?")
			.run(JSON.stringify({ platform: "codex-cloud" }), SUBJECT);
		const client = createRouterClient(externalAgentIdentityContractRouter, {
			context: context({ type: "apikey", id: "subject-key" }),
		});
		await expect(
			client.issueMcpCredential({
				organizationId: ORG,
				principalId: SUBJECT,
				sessionId: SUBJECT_SESSION,
				mcpServerUrl: "https://example.mcp.tedix.dev/mcp",
				scopes: ["mcp:work.read"],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("returns BAD_REQUEST for a scope removed from the target after the session started and releases the lease", async () => {
		const requestContext = context({ type: "apikey", id: "subject-key" });
		requestContext.env = {
			ENVIRONMENT: "test",
			DESCOPE_PROJECT_ID: "test-project",
			DESCOPE_MANAGEMENT_KEY: "test-key",
		} as CloudflareEnv;
		vi.spyOn(
			requestContext.db.query.externalAgentSessions,
			"findFirst",
		).mockResolvedValue({
			principal: { displayName: "Subject" },
			harness: "codex",
		} as never);
		vi.spyOn(requestContext.db.query.apps, "findFirst").mockResolvedValue({
			metadata: { mcpConfig: { descopeResourceId: "resource" } },
		} as never);
		vi.mocked(loadDescopeMcpServer).mockResolvedValueOnce({
			approvedScopes: { connectionsScopes: [{ name: "mcp:skills" }] },
		} as Awaited<ReturnType<typeof loadDescopeMcpServer>>);
		const client = createRouterClient(externalAgentIdentityContractRouter, {
			context: requestContext,
		});

		await expect(
			client.issueMcpCredential({
				organizationId: ORG,
				principalId: SUBJECT,
				sessionId: SUBJECT_SESSION,
				mcpServerUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				scopes: ["mcp:stale"],
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("mcp:stale"),
		});
		expect(loadDescopeMcpServer).toHaveBeenCalledWith(
			expect.objectContaining({ DESCOPE_PROJECT_ID: "test-project" }),
			"resource",
		);
		expect(
			sqlite
				.prepare(
					"SELECT count(*) AS count FROM external_agent_mcp_issuance_leases",
				)
				.get(),
		).toEqual({ count: 0 });
	});

	it("rejects authority absent from the target MCP resource", () => {
		expect(() =>
			resolveExternalAgentMcpClientScopes(["platform:admin"], {
				permissionsScopes: [],
				attributesScopes: [],
				connectionsScopes: [{ name: "mcp:skills" }, { name: "mcp:observe" }],
			}),
		).toThrow("not approved by the target resource");
	});

	it("preserves platform:admin when the target resource approves it", () => {
		expect(
			resolveExternalAgentMcpClientScopes(["platform:admin"], {
				connectionsScopes: [
					{ name: "mcp:observe" },
					{ name: "platform:admin" },
				],
			}),
		).toEqual(["platform:admin"]);
	});

	it("does not broaden a non-admin principal", () => {
		expect(
			resolveExternalAgentMcpClientScopes(["mcp:skills"], {
				connectionsScopes: [{ name: "mcp:observe" }, { name: "mcp:skills" }],
			}),
		).toEqual(["mcp:skills"]);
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
		sqlite
			.prepare(
				"UPDATE external_agent_principals SET credential_binding_type = 'github_actions_oidc', metadata = ? WHERE id = ?",
			)
			.run(JSON.stringify(metadata), SUBJECT);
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
			JSON.stringify({
				scope: "mcp:work.read",
				exp: expiresAt,
				iss: "Ptest",
			}),
		)}.fixture-signature`;
		const grant = await issueExternalAgentWorkloadGrant({
			organizationId: ORG,
			principalId: SUBJECT,
			sessionId: SUBJECT_SESSION,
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
		const client = createRouterClient(externalAgentIdentityContractRouter, {
			context: ctx,
		});
		return { client, ctx, accessToken };
	}
	it("publishes a session-bound bearer without creating a client or taking a lease", async () => {
		vi.mocked(createDescopeMcpServerClient).mockClear();
		const { client, accessToken } = await fixture();
		const result = await client.issueMcpCredential({
			organizationId: ORG,
			principalId: SUBJECT,
			sessionId: SUBJECT_SESSION,
			scopes: ["mcp:work.read"],
			mcpServerUrl: resource,
		});
		expect(result.accessToken).toBe(accessToken);
		expect(result.clientRecordId).toBe(
			await federatedWorkloadCredentialId(accessToken),
		);
		expect(createDescopeMcpServerClient).not.toHaveBeenCalled();
		expect(
			sqlite
				.prepare("SELECT count(*) AS n FROM external_agent_mcp_issuance_leases")
				.get(),
		).toEqual({ n: 0 });
		const resolved = await client.resolveFederatedSessionAuth({
			clientRecordId: result.clientRecordId,
			mcpServerId: "resource",
			clientId: config.clientId,
		});
		expect(resolved.session.id).toBe(SUBJECT_SESSION);
		await expect(
			client.resolveFederatedSessionAuth({
				clientRecordId: result.clientRecordId,
				mcpServerId: "wrong-resource",
				clientId: config.clientId,
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		await expect(
			client.resolveFederatedSessionAuth({
				clientRecordId: result.clientRecordId,
				mcpServerId: "resource",
				clientId: "wrong-client",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		sqlite
			.prepare(
				"UPDATE external_agent_sessions SET status = 'ended', ended_at = '2026-07-20T00:02:00.000Z' WHERE id = ?",
			)
			.run(SUBJECT_SESSION);
		await expect(
			client.resolveFederatedSessionAuth({
				clientRecordId: result.clientRecordId,
				mcpServerId: "resource",
				clientId: config.clientId,
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});
	it("revokes only the bearer ledger entry, leaving the shared client intact", async () => {
		const { client, ctx } = await fixture();
		const result = await client.issueMcpCredential({
			organizationId: ORG,
			principalId: SUBJECT,
			sessionId: SUBJECT_SESSION,
			scopes: ["mcp:work.read"],
			mcpServerUrl: resource,
		});
		const otherCredentialId = await federatedWorkloadCredentialId(
			"other-session-token",
		);
		sqlite
			.prepare(
				"UPDATE external_agent_principals SET credential_binding_type = 'github_actions_oidc', metadata = (SELECT metadata FROM external_agent_principals WHERE id = ?) WHERE id = ?",
			)
			.run(SUBJECT, REVIEWER);
		sqlite
			.prepare(
				"UPDATE external_agent_mcp_credentials SET client_record_id = ? WHERE session_id = ?",
			)
			.run(otherCredentialId, REVIEWER_SESSION);
		ctx.headers.set(
			"X-Tedix-External-Agent-Client-Record-Id",
			result.clientRecordId,
		);
		vi.mocked(deleteDescopeMcpServerClient).mockClear();
		await client.revokeMcpCredential({
			organizationId: ORG,
			principalId: SUBJECT,
			sessionId: SUBJECT_SESSION,
			clientRecordId: result.clientRecordId,
		});
		expect(deleteDescopeMcpServerClient).not.toHaveBeenCalled();
		const other = await client.resolveFederatedSessionAuth({
			clientRecordId: otherCredentialId,
			mcpServerId: "resource",
			clientId: config.clientId,
		});
		expect(other.session.id).toBe(REVIEWER_SESSION);
		await expect(
			client.resolveFederatedSessionAuth({
				clientRecordId: result.clientRecordId,
				mcpServerId: "resource",
				clientId: config.clientId,
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});
	it.each([
		"UPDATE external_agent_principals SET status = 'suspended' WHERE id = ?",
		"UPDATE external_agent_principals SET metadata = '{}' WHERE id = ?",
	])(
		"rejects a credential when live principal authority changes: %s",
		async (sql) => {
			const { client } = await fixture();
			const issued = await client.issueMcpCredential({
				organizationId: ORG,
				principalId: SUBJECT,
				sessionId: SUBJECT_SESSION,
				scopes: ["mcp:work.read"],
				mcpServerUrl: resource,
			});
			sqlite.prepare(sql).run(SUBJECT);
			await expect(
				client.resolveFederatedSessionAuth({
					clientRecordId: issued.clientRecordId,
					mcpServerId: "resource",
					clientId: config.clientId,
				}),
			).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		},
	);
	it("requires the trusted edge to resolve bearer hashes", async () => {
		const { ctx } = await fixture();
		ctx.authType = "user";
		ctx.user = { sub: "owner" } as never;
		ctx.headers = new Headers();
		const client = createRouterClient(externalAgentIdentityContractRouter, {
			context: ctx,
		});
		await expect(
			client.resolveFederatedSessionAuth({
				clientRecordId: `wif:${"a".repeat(64)}`,
				mcpServerId: "resource",
				clientId: config.clientId,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
