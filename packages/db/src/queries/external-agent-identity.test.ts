import { buildExternalAgentSessionHarnessesByIdsStatement } from "./external-agent-identity/session-state";
import { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { renderLogsDbSchema } from "../../scripts/logs-db-schema";
import { describe, expect, it } from "vite-plus/test";
import { configureLogStore, createDbClient, type DbClient } from "../client";
import {
	externalAgentAttributions,
	externalAgentMcpCredentials,
} from "../schema/external-agent-identity";
import { auditEvents } from "../schema/audit-events";
import { workAttempts } from "../schema/work-items";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { readExternalAgentAttributionById } from "./external-agent-identity/attribution";
import { getExternalAgentContextualReputation } from "./external-agent-identity/contextual-reputation";
import {
	endExternalAgentSession,
	recordExternalAgentKnowledgeCheckpoint,
	recordExternalAgentKnowledgeDisposition,
} from "./external-agent-identity/knowledge-lifecycle";
import {
	acquireExternalAgentMcpIssuanceLease,
	listActiveExternalAgentMcpCredentials,
	markExternalAgentMcpCredentialCleanupAttempted,
	refreshExternalAgentMcpCredentialUnderLease,
	recordExternalAgentMcpCredential,
	recordExternalAgentMcpCredentialUnderLease,
	releaseExternalAgentMcpIssuanceLease,
	resolveAuthorizedExternalAgentMcpSession,
	revokeExternalAgentMcpCredential,
} from "./external-agent-identity/mcp-credentials";
import { recordVerifiedExternalAgentMcpExecution } from "./external-agent-identity/mcp-executions";
import {
	createExternalAgentPrincipal,
	type ExternalAgentIdentityError,
	getExternalAgentPrincipal,
	listExternalAgentVerificationFixtures,
	renameExternalAgentPrincipal,
	setExternalAgentPrincipalStatus,
	setExternalAgentVerificationFixtureStatus,
} from "./external-agent-identity/principals";
import {
	recordExternalAgentReviewEvidence,
	remediateExternalAgentReviewEvidence,
} from "./external-agent-identity/review-evidence";
import {
	hasExternalAgentSessionWorkAttempt,
	hasExternalAgentWorkAttempt,
	openExternalAgentSession,
	resolveActiveExternalAgentSession,
} from "./external-agent-identity/sessions";

const ORG = "00000000-0000-4000-8000-000000000001";
const NOW = "2026-07-20T00:00:00.000Z";
const LATER = "2026-07-20T00:05:00.000Z";

function fixture(onPrepare?: (query: string) => void): DbClient {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Cases seed Attempts that only carry an executor identity; admission is
	// not what this suite checks.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	for (const id of ["key-1", "key-derived-reviewer", "key-reviewer"])
		sqlite
			.prepare(
				"INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview, status) VALUES (?, ?, ?1, ?1, ?1, 'active')",
			)
			.run(id, ORG);
	return createDbClient(createD1Facade(sqlite, { onPrepare }));
}

async function principal(
	db: DbClient,
	id = "00000000-0000-4000-8000-000000000010",
) {
	return createExternalAgentPrincipal(db, {
		id,
		organizationId: ORG,
		key: "codex-primary",
		displayName: "Codex primary",
		credentialBindingType: "api_key",
		credentialBindingId: "key-1",
		createdByType: "user",
		createdById: "owner-1",
		createdAt: NOW,
	});
}

function sessionInput(principalId: string) {
	return {
		id: "00000000-0000-4000-8000-000000000020",
		organizationId: ORG,
		principalId,
		externalSessionKey: "codex:thread-1",
		harness: "codex",
		harnessVersion: "26.715",
		modelProvider: "openai",
		modelId: "gpt-5.6",
		modelVersion: "2026-07-20",
		identitySource: "native" as const,
		startedAt: NOW,
	};
}

const REVIEW_CONTEXT = {
	taskFamily: "typescript-change",
	repositoryKey: "github:tedix/tedix",
	repositoryVersion: "sha:abc123",
	riskLevel: "high" as const,
	environment: "production",
};

async function execution(
	db: DbClient,
	options: {
		principalId?: string;
		sessionId?: string;
		id?: string;
		targetId?: string;
		occurredAt?: string;
	} = {},
) {
	const [proof] = await db
		.insert(externalAgentAttributions)
		.values({
			id: options.id ?? "00000000-0000-4000-8000-000000000030",
			organizationId: ORG,
			principalId:
				options.principalId ?? "00000000-0000-4000-8000-000000000010",
			sessionId: options.sessionId ?? "00000000-0000-4000-8000-000000000020",
			targetType: "mcp_execution",
			targetId: options.targetId ?? "execution-1",
			role: "executor",
			metadata: {
				reputationContext: REVIEW_CONTEXT,
				provenanceCertification: { source: "mcp_gateway", verifier: "tedix" },
			},
			occurredAt: options.occurredAt ?? NOW,
		})
		.returning();
	return proof!;
}

function reviewInput(
	executionAttributionId: string,
	overrides: Partial<
		Parameters<typeof recordExternalAgentReviewEvidence>[1]
	> = {},
) {
	return {
		id: crypto.randomUUID(),
		organizationId: ORG,
		executionAttributionId,
		reviewerPrincipalType: "user" as const,
		reviewerPrincipalId: "reviewer-1",
		context: REVIEW_CONTEXT,
		outcome: "success" as const,
		score: 1,
		policyViolationSeverity: 0,
		reviewMethod: "independent-reproduction",
		evidenceRefs: ["artifact://review-1"],
		occurredAt: NOW,
		...overrides,
	};
}

describe("external-agent identity", () => {
	it("matches knowledge Work Item checkouts by the full external-agent identity", async () => {
		const db = fixture();
		await db.insert(workAttempts).values({
			id: "00000000-0000-4000-8000-000000000096",
			workItemId: "00000000-0000-4000-8000-000000000099",
			orgId: ORG,
			executorType: "external_agent",
			executorId: "00000000-0000-4000-8000-000000000010",
			executorSessionId: "00000000-0000-4000-8000-000000000020",
			runtimeState: "finished",
			outcome: "succeeded",
			attemptNumber: 1,
			startedAt: NOW,
			heartbeatAt: NOW,
			finishedAt: NOW,
			metadata: {},
		});

		const identity = {
			organizationId: ORG,
			workItemId: "00000000-0000-4000-8000-000000000099",
			principalId: "00000000-0000-4000-8000-000000000010",
			sessionId: "00000000-0000-4000-8000-000000000020",
		};
		await expect(hasExternalAgentWorkAttempt(db, identity)).resolves.toBe(true);
		await expect(
			hasExternalAgentSessionWorkAttempt(db, identity),
		).resolves.toBe(true);
		await expect(
			hasExternalAgentWorkAttempt(db, {
				...identity,
				organizationId: "00000000-0000-4000-8000-000000000002",
			}),
		).resolves.toBe(false);
		await expect(
			hasExternalAgentSessionWorkAttempt(db, {
				organizationId: ORG,
				principalId: identity.principalId,
				sessionId: "00000000-0000-4000-8000-000000000021",
			}),
		).resolves.toBe(false);
		await expect(
			hasExternalAgentWorkAttempt(db, {
				...identity,
				workItemId: "00000000-0000-4000-8000-000000000098",
			}),
		).resolves.toBe(false);
		await expect(
			hasExternalAgentWorkAttempt(db, {
				...identity,
				principalId: "00000000-0000-4000-8000-000000000011",
			}),
		).resolves.toBe(false);
		await expect(
			hasExternalAgentWorkAttempt(db, {
				...identity,
				sessionId: "00000000-0000-4000-8000-000000000021",
			}),
		).resolves.toBe(false);
	});

	it("resolves composite session relations without join-shaped rows", async () => {
		const db = fixture();
		const actor = await principal(db);
		const run = await openExternalAgentSession(db, sessionInput(actor.id));
		const credential = await recordExternalAgentMcpCredential(db, {
			id: "00000000-0000-4000-8000-000000000040",
			organizationId: ORG,
			principalId: actor.id,
			sessionId: run.id,
			clientRecordId: "aih-client-record-rqb",
			mcpServerId: "aih-server-1",
			mcpServerUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			issuedAt: NOW,
			expiresAt: "2026-07-20T01:00:00.000Z",
		});

		await expect(
			resolveActiveExternalAgentSession(db, {
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
			}),
		).resolves.toMatchObject({
			principal: { id: actor.id, status: "active" },
			session: { id: run.id, externalSessionKey: run.externalSessionKey },
		});
		await setExternalAgentPrincipalStatus(db, {
			organizationId: ORG,
			principalId: actor.id,
			status: "suspended",
			updatedAt: LATER,
		});
		await expect(
			resolveActiveExternalAgentSession(db, {
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
			}),
		).resolves.toBeNull();
	});

	it("lets an agent suspend and reactivate only another verification fixture", async () => {
		const db = fixture();
		const agent = await principal(db);
		const create = (id: string, key: string, metadata = {}) =>
			createExternalAgentPrincipal(db, {
				id,
				organizationId: ORG,
				key,
				displayName: key,
				credentialBindingType: "api_key",
				credentialBindingId: key,
				createdByType: "user",
				createdById: "owner-1",
				createdAt: NOW,
				metadata,
			});
		const target = await create(
			"00000000-0000-4000-8000-000000000011",
			"key-reviewer",
			{ verificationFixture: true },
		);
		const real = await create(
			"00000000-0000-4000-8000-000000000012",
			"key-derived-reviewer",
		);
		const targetRun = await openExternalAgentSession(db, {
			...sessionInput(target.id),
			id: "00000000-0000-4000-8000-000000000021",
			externalSessionKey: "codex:fixture",
		});
		const realRun = await openExternalAgentSession(db, {
			...sessionInput(real.id),
			id: "00000000-0000-4000-8000-000000000022",
			externalSessionKey: "codex:real",
		});
		const change = (
			principalId: string,
			status: "active" | "suspended",
			actorPrincipalId = agent.id,
		) =>
			setExternalAgentVerificationFixtureStatus(db, {
				organizationId: ORG,
				principalId,
				actorPrincipalId,
				actorSessionId: "session-1",
				status,
				updatedAt: LATER,
			});

		expect(
			(
				await listExternalAgentVerificationFixtures(db, { organizationId: ORG })
			).map((row) => row.id),
		).toEqual([target.id]);
		await expect(change(target.id, "suspended")).resolves.toMatchObject({
			status: "suspended",
		});
		await expect(
			resolveActiveExternalAgentSession(db, {
				organizationId: ORG,
				principalId: target.id,
				sessionId: targetRun.id,
			}),
		).resolves.toBeNull();
		await expect(change(target.id, "active")).resolves.toMatchObject({
			status: "active",
		});
		// A real principal, the agent itself and a retired fixture stay untouched.
		await expect(change(real.id, "suspended")).rejects.toMatchObject({
			reason: "principal_not_found",
		});
		await expect(
			change(target.id, "suspended", target.id),
		).rejects.toMatchObject({ reason: "principal_not_found" });
		await setExternalAgentPrincipalStatus(db, {
			organizationId: ORG,
			principalId: target.id,
			status: "retired",
			updatedAt: LATER,
		});
		await expect(change(target.id, "active")).rejects.toMatchObject({
			reason: "principal_not_found",
		});
		await expect(
			getExternalAgentPrincipal(db, {
				organizationId: ORG,
				principalId: real.id,
			}),
		).resolves.toMatchObject({ status: "active" });
		await expect(
			resolveActiveExternalAgentSession(db, {
				organizationId: ORG,
				principalId: real.id,
				sessionId: realRun.id,
			}),
		).resolves.not.toBeNull();
		const audit = await db.select().from(auditEvents);
		expect(
			audit.map((row) => [
				row.actorId,
				row.actorType,
				row.resourceId,
				row.metadata,
			]),
		).toEqual([
			[
				agent.id,
				"external_agent",
				target.id,
				{ from: "active", to: "suspended", sessionId: "session-1" },
			],
			[
				agent.id,
				"external_agent",
				target.id,
				{ from: "suspended", to: "active", sessionId: "session-1" },
			],
		]);
	});

	it("renames only the display name and keeps the key", async () => {
		const db = fixture();
		const actor = await principal(db);
		const renamed = await renameExternalAgentPrincipal(db, {
			organizationId: ORG,
			principalId: actor.id,
			displayName: "Local coding agents (ada@laptop)",
			updatedAt: LATER,
		});
		expect(renamed).toMatchObject({
			id: actor.id,
			key: actor.key,
			displayName: "Local coding agents (ada@laptop)",
			updatedAt: LATER,
		});
		await expect(
			renameExternalAgentPrincipal(db, {
				organizationId: "00000000-0000-4000-8000-0000000000ff",
				principalId: actor.id,
				displayName: "Cross-org rename",
				updatedAt: LATER,
			}),
		).rejects.toMatchObject({ reason: "principal_not_found" });
	});

	it("keeps one stable principal per credential binding", async () => {
		const db = fixture();
		const first = await principal(db);
		const replay = await principal(db, "00000000-0000-4000-8000-000000000011");
		expect(replay.id).toBe(first.id);

		await expect(
			createExternalAgentPrincipal(db, {
				id: "00000000-0000-4000-8000-000000000012",
				organizationId: ORG,
				key: "impersonator",
				displayName: "Impersonator",
				credentialBindingType: "api_key",
				credentialBindingId: "key-1",
				createdByType: "user",
				createdById: "owner-1",
				createdAt: NOW,
			}),
		).rejects.toMatchObject<Partial<ExternalAgentIdentityError>>({
			reason: "binding_conflict",
		});
	});

	it("makes Agent-Session tuples immutable and exact replays idempotent", async () => {
		const db = fixture();
		const actor = await principal(db);
		const input = sessionInput(actor.id);
		const first = await openExternalAgentSession(db, input);
		const replay = await openExternalAgentSession(db, {
			...input,
			id: "00000000-0000-4000-8000-000000000021",
		});
		expect(replay.id).toBe(first.id);

		await expect(
			openExternalAgentSession(db, {
				...input,
				id: "00000000-0000-4000-8000-000000000022",
				modelVersion: "changed-under-same-session",
			}),
		).rejects.toMatchObject<Partial<ExternalAgentIdentityError>>({
			reason: "immutable_session_conflict",
		});
	});

	it("reopens existing sessions without writes and still rejects suspended principals", async () => {
		const queries: string[] = [];
		const db = fixture((query) => queries.push(query));
		const actor = await principal(db);
		const input = sessionInput(actor.id);
		const first = await openExternalAgentSession(db, input);
		queries.length = 0;
		expect(
			await openExternalAgentSession(db, { ...input, id: crypto.randomUUID() }),
		).toEqual(first);
		expect(queries.length).toBeGreaterThan(0);
		expect(queries.every((query) => /^\s*select\b/i.test(query))).toBe(true);
		await setExternalAgentPrincipalStatus(db, {
			organizationId: ORG,
			principalId: actor.id,
			status: "suspended",
			updatedAt: LATER,
		});
		await expect(openExternalAgentSession(db, input)).rejects.toMatchObject({
			reason: "principal_inactive",
		});
	});

	it("arbitrates simultaneous first opens with the unique session constraint", async () => {
		const db = fixture();
		const actor = await principal(db);
		const input = sessionInput(actor.id);
		const sessions = await Promise.all([
			openExternalAgentSession(db, input),
			openExternalAgentSession(db, { ...input, id: crypto.randomUUID() }),
		]);
		expect(sessions[0]).toEqual(sessions[1]);
	});

	it("tracks derived sessions without credit eligibility", async () => {
		const db = fixture();
		const actor = await principal(db);
		const run = await openExternalAgentSession(db, {
			...sessionInput(actor.id),
			identitySource: "derived",
		});
		expect(run.creditEligible).toBe(false);
	});

	it("records bounded idempotent knowledge checkpoints and immutable disposition", async () => {
		const db = fixture();
		const actor = await principal(db);
		const run = await openExternalAgentSession(db, sessionInput(actor.id));
		const checkpoint = {
			idempotencyKey: "checkpoint-1",
			workItemId: "00000000-0000-4000-8000-000000000097",
			summary: "Confirmed the session lifecycle boundary.",
			evidenceRefs: ["commit:abc"],
			artifactRef: null,
			recordedAt: NOW,
		};
		expect(
			await recordExternalAgentKnowledgeCheckpoint(db, {
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
				checkpoint,
			}),
		).toEqual(checkpoint);
		expect(
			await recordExternalAgentKnowledgeCheckpoint(db, {
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
				checkpoint: { ...checkpoint, recordedAt: LATER },
			}),
		).toEqual(checkpoint);

		const disposition = {
			type: "no_handoff" as const,
			idempotencyKey: "finish-1",
			workItemId: checkpoint.workItemId,
			reason: "Only lifecycle test data was produced.",
			recordedAt: LATER,
		};
		expect(
			await recordExternalAgentKnowledgeDisposition(db, {
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
				disposition,
			}),
		).toEqual(disposition);
		await expect(
			recordExternalAgentKnowledgeDisposition(db, {
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
				disposition: { ...disposition, reason: "Conflicting reason." },
			}),
		).rejects.toMatchObject<Partial<ExternalAgentIdentityError>>({
			reason: "knowledge_disposition_conflict",
		});
	});

	it("ends sessions permanently", async () => {
		const db = fixture();
		const actor = await principal(db);
		const input = sessionInput(actor.id);
		const run = await openExternalAgentSession(db, input);
		await expect(
			endExternalAgentSession(db, {
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
				endedAt: LATER,
			}),
		).rejects.toMatchObject<Partial<ExternalAgentIdentityError>>({
			reason: "knowledge_disposition_required",
		});
		await recordExternalAgentKnowledgeDisposition(db, {
			organizationId: ORG,
			principalId: actor.id,
			sessionId: run.id,
			disposition: {
				type: "no_handoff",
				idempotencyKey: "end-test",
				workItemId: "00000000-0000-4000-8000-000000000099",
				reason: "Test session contains no reusable knowledge.",
				recordedAt: NOW,
			},
		});
		await db.insert(workAttempts).values({
			id: "00000000-0000-4000-8000-000000000096",
			workItemId: "00000000-0000-4000-8000-000000000099",
			orgId: ORG,
			executorType: "external_agent",
			executorId: actor.id,
			executorSessionId: run.id,
			runtimeState: "running",
			attemptNumber: 1,
			startedAt: NOW,
			heartbeatAt: NOW,
			metadata: {},
		});
		await expect(
			endExternalAgentSession(db, {
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
				endedAt: LATER,
			}),
		).rejects.toMatchObject<Partial<ExternalAgentIdentityError>>({
			reason: "active_work_item_attempt",
		});
		await db
			.update(workAttempts)
			.set({
				runtimeState: "finished",
				outcome: "succeeded",
				finishedAt: LATER,
				version: 2,
			})
			.where(eq(workAttempts.executorSessionId, run.id));
		const ended = await endExternalAgentSession(db, {
			organizationId: ORG,
			principalId: actor.id,
			sessionId: run.id,
			endedAt: LATER,
		});
		expect(ended.status).toBe("ended");
		await expect(
			openExternalAgentSession(db, {
				...input,
				id: "00000000-0000-4000-8000-000000000023",
				startedAt: LATER,
			}),
		).rejects.toMatchObject<Partial<ExternalAgentIdentityError>>({
			reason: "session_ended",
		});
	});

	it("atomically ends and idempotently replays a zero-work session", async () => {
		const db = fixture();
		const actor = await principal(db);
		const run = await openExternalAgentSession(db, sessionInput(actor.id));
		const zeroWorkDisposition = {
			idempotencyKey: "diagnostic-session-v1",
			reason: "The session never acquired a Work Item checkout.",
		};
		const ended = await endExternalAgentSession(db, {
			organizationId: ORG,
			principalId: actor.id,
			sessionId: run.id,
			endedAt: NOW,
			zeroWorkDisposition,
		});
		expect(ended).toMatchObject({
			status: "ended",
			metadata: {
				knowledgeLifecycle: {
					disposition: {
						type: "zero_work",
						...zeroWorkDisposition,
					},
				},
			},
		});
		await expect(
			endExternalAgentSession(db, {
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
				endedAt: LATER,
				zeroWorkDisposition,
			}),
		).resolves.toMatchObject({ status: "ended", endedAt: NOW });
		await expect(
			endExternalAgentSession(db, {
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
				endedAt: LATER,
				zeroWorkDisposition: {
					...zeroWorkDisposition,
					reason: "A conflicting replay.",
				},
			}),
		).rejects.toMatchObject<Partial<ExternalAgentIdentityError>>({
			reason: "knowledge_disposition_conflict",
		});
	});

	it.each(["active", "released"] as const)(
		"rejects zero-work close after a %s checkout",
		async (status) => {
			const db = fixture();
			const actor = await principal(db);
			const run = await openExternalAgentSession(db, sessionInput(actor.id));
			await db.insert(workAttempts).values({
				id: "00000000-0000-4000-8000-000000000096",
				workItemId: "00000000-0000-4000-8000-000000000099",
				orgId: ORG,
				executorType: "external_agent",
				executorId: actor.id,
				executorSessionId: run.id,
				runtimeState: status === "active" ? "running" : "finished",
				...(status === "released" ? { outcome: "succeeded" as const } : {}),
				attemptNumber: 1,
				startedAt: NOW,
				heartbeatAt: NOW,
				...(status === "released" ? { finishedAt: LATER } : {}),
				metadata: {},
			});
			await expect(
				endExternalAgentSession(db, {
					organizationId: ORG,
					principalId: actor.id,
					sessionId: run.id,
					endedAt: LATER,
					zeroWorkDisposition: {
						idempotencyKey: `zero-work-${status}`,
						reason: "This session has checkout history.",
					},
				}),
			).rejects.toMatchObject<Partial<ExternalAgentIdentityError>>({
				reason: "knowledge_disposition_conflict",
			});
		},
	);

	it("rejects reopening a session ended by principal suspension", async () => {
		const db = fixture();
		const actor = await principal(db);
		await openExternalAgentSession(db, sessionInput(actor.id));
		await setExternalAgentPrincipalStatus(db, {
			organizationId: ORG,
			principalId: actor.id,
			status: "suspended",
			updatedAt: LATER,
		});
		await setExternalAgentPrincipalStatus(db, {
			organizationId: ORG,
			principalId: actor.id,
			status: "active",
			updatedAt: "2026-07-20T00:06:00.000Z",
		});
		await expect(
			openExternalAgentSession(db, {
				...sessionInput(actor.id),
				id: "00000000-0000-4000-8000-000000000025",
				startedAt: "2026-07-20T00:06:00.000Z",
			}),
		).rejects.toMatchObject<Partial<ExternalAgentIdentityError>>({
			reason: "session_ended",
		});
	});

	it("commits one credential-authenticated MCP receipt across retries and rotation", async () => {
		const db = fixture();
		const actor = await principal(db);
		const session = await openExternalAgentSession(db, sessionInput(actor.id));
		const now = new Date().toISOString();
		const credential = await recordExternalAgentMcpCredential(db, {
			id: "credential",
			organizationId: ORG,
			principalId: actor.id,
			sessionId: session.id,
			clientRecordId: "gateway-client",
			mcpServerId: "gateway",
			mcpServerUrl: "https://gateway.example/mcp",
			issuedAt: NOW,
			expiresAt: now,
		});
		const input = {
			id: "receipt",
			organizationId: ORG,
			principalId: actor.id,
			sessionId: session.id,
			clientRecordId: credential.clientRecordId,
			targetId: "call",
			metadata: { tool: { name: "test-tool" } },
			occurredAt: now,
		};
		const legacy = await recordVerifiedExternalAgentMcpExecution(db, {
			...input,
			id: "legacy",
			targetId: "legacy",
		});
		function logPartition(id: string) {
			const sqlite = new DatabaseSync(":memory:");
			sqlite.exec(renderLogsDbSchema());
			sqlite
				.prepare("INSERT INTO log_partition VALUES (?, 'active', ?, NULL, ?)")
				.run(id, now, now);
			return { sqlite, binding: createD1Facade(sqlite) };
		}
		const first = logPartition("first");
		configureLogStore(db, { LOGS_DB: first.binding });
		expect(
			await recordVerifiedExternalAgentMcpExecution(
				db,
				{
					...input,
					id: "retry",
					targetId: legacy.targetId,
				},
				true,
			),
		).toEqual(legacy);

		await expect(
			recordVerifiedExternalAgentMcpExecution(
				db,
				{
					...input,
					clientRecordId: "wrong-credential",
				},
				true,
			),
		).rejects.toMatchObject({ reason: "credential_inactive" });
		expect(
			await readExternalAgentAttributionById(db, ORG, input.id),
		).toBeUndefined();

		first.sqlite
			.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON external_agent_attributions
			BEGIN SELECT RAISE(ABORT, 'destination unavailable'); END;`);
		await expect(
			recordVerifiedExternalAgentMcpExecution(db, input, true),
		).rejects.toThrow();
		expect(
			await readExternalAgentAttributionById(db, ORG, input.id),
		).toBeUndefined();
		first.sqlite.exec("DROP TRIGGER reject_receipt");

		const [receipt, duplicate] = await Promise.all([
			recordVerifiedExternalAgentMcpExecution(db, input, true),
			recordVerifiedExternalAgentMcpExecution(
				db,
				{ ...input, id: "concurrent" },
				true,
			),
		]);
		expect(duplicate).toEqual(receipt);
		expect(await db.select().from(externalAgentAttributions)).toEqual([legacy]);
		expect(await readExternalAgentAttributionById(db, ORG, receipt.id)).toEqual(
			receipt,
		);
		expect(receipt.metadata).toMatchObject(input.metadata);
		expect(
			await readExternalAgentAttributionById(db, "other-tenant", receipt.id),
		).toBeUndefined();

		const reputationContext = {
			taskFamily: "change",
			repositoryKey: "repo",
			repositoryVersion: "v1",
			riskLevel: "low" as const,
			environment: "test",
		};
		const reviewable = await recordVerifiedExternalAgentMcpExecution(
			db,
			{
				...input,
				id: "reviewable",
				targetId: "reviewable",
				metadata: { reputationContext },
			},
			true,
		);
		expect(
			await db
				.select()
				.from(externalAgentAttributions)
				.where(eq(externalAgentAttributions.id, reviewable.id)),
		).toEqual([reviewable]);
		const review = {
			id: "review",
			organizationId: ORG,
			executionAttributionId: reviewable.id,
			reviewerPrincipalType: "user" as const,
			reviewerPrincipalId: "independent-user",
			context: reputationContext,
			outcome: "success" as const,
			score: 1,
			policyViolationSeverity: 0,
			reviewMethod: "manual",
			evidenceRefs: ["artifact://mcp-receipt-review"],
			occurredAt: now,
		};
		await expect(
			recordExternalAgentReviewEvidence(db, review),
		).resolves.toMatchObject({
			executionAttributionId: reviewable.id,
		});
		await expect(
			recordExternalAgentReviewEvidence(db, {
				...review,
				executionAttributionId: receipt.id,
			}),
		).rejects.toMatchObject({ reason: "review_conflict" });

		const crossRoute = { ...input, id: "direct-race", targetId: "cross-route" };
		const race = await Promise.allSettled([
			recordVerifiedExternalAgentMcpExecution(db, crossRoute, true),
			recordVerifiedExternalAgentMcpExecution(
				db,
				{
					...crossRoute,
					id: "core-race",
					metadata: { reputationContext },
				},
				true,
			),
		]);
		expect(race.filter((result) => result.status === "fulfilled")).toHaveLength(
			1,
		);
		const firstId = await readExternalAgentAttributionById(
			db,
			ORG,
			"direct-race",
		);
		const secondId = await readExternalAgentAttributionById(
			db,
			ORG,
			"core-race",
		);
		expect([firstId, secondId].filter(Boolean)).toHaveLength(1);

		first.sqlite
			.prepare("UPDATE log_partition SET state = 'sealed', to_ts = ?")
			.run(now);
		await expect(
			recordVerifiedExternalAgentMcpExecution(
				db,
				{
					...input,
					id: "stale-writer",
					targetId: "new-call",
				},
				true,
			),
		).rejects.toThrow("destination did not commit");
		const next = logPartition("next");
		configureLogStore(db, { LOGS_DB: next.binding, LOGS_DB_1: first.binding });
		expect(
			await recordVerifiedExternalAgentMcpExecution(
				db,
				{ ...input, id: "after-rotation" },
				true,
			),
		).toEqual(receipt);
		expect(
			await recordVerifiedExternalAgentMcpExecution(db, {
				...input,
				id: "after-rollback",
				occurredAt: new Date(Date.now() - 30 * 86_400_000).toISOString(),
			}),
		).toEqual(receipt);
		expect(
			next.sqlite.prepare("SELECT id FROM external_agent_attributions").all(),
		).toEqual([]);
	});

	it("reads only the log partitions that can hold a new MCP receipt", async () => {
		const db = fixture();
		const actor = await principal(db);
		const session = await openExternalAgentSession(db, sessionInput(actor.id));
		const daysAgo = (days: number) =>
			new Date(Date.now() - days * 86_400_000).toISOString();
		await recordExternalAgentMcpCredential(db, {
			id: "credential",
			organizationId: ORG,
			principalId: actor.id,
			sessionId: session.id,
			clientRecordId: "gateway-client",
			mcpServerId: "gateway",
			mcpServerUrl: "https://gateway.example/mcp",
			issuedAt: NOW,
			expiresAt: daysAgo(-1),
		});
		const reads: Record<string, number> = {};
		function partition(id: string, state: string, toTs: string | null) {
			const sqlite = new DatabaseSync(":memory:");
			sqlite.exec(renderLogsDbSchema());
			sqlite
				.prepare("INSERT INTO log_partition VALUES (?, ?, ?, ?, ?)")
				.run(id, state, daysAgo(30), toTs, daysAgo(30));
			return createD1Facade(sqlite, {
				onPrepare: (query) => {
					if (
						/^\s*select/i.test(query) &&
						query.includes('"external_agent_attributions"')
					)
						reads[id] = (reads[id] ?? 0) + 1;
				},
			});
		}
		configureLogStore(db, {
			LOGS_DB: partition("active", "active", null),
			LOGS_DB_1: partition("recent", "sealed", daysAgo(0)),
			LOGS_DB_2: partition("old", "sealed", daysAgo(3)),
		});
		const input = {
			id: "receipt",
			organizationId: ORG,
			principalId: actor.id,
			sessionId: session.id,
			clientRecordId: "gateway-client",
			targetId: "call",
			occurredAt: daysAgo(0),
		};

		const receipt = await recordVerifiedExternalAgentMcpExecution(
			db,
			input,
			true,
		);
		expect(reads).toEqual({ recent: 1 });

		expect(
			await recordVerifiedExternalAgentMcpExecution(
				db,
				{ ...input, id: "retry" },
				true,
			),
		).toEqual(receipt);
		await expect(
			recordVerifiedExternalAgentMcpExecution(
				db,
				{ ...input, id: "other", metadata: { changed: true } },
				true,
			),
		).rejects.toMatchObject({ reason: "binding_conflict" });

		for (const key of Object.keys(reads)) delete reads[key];
		await recordVerifiedExternalAgentMcpExecution(db, {
			...input,
			id: "core-write",
			targetId: "core-call",
		});
		expect(reads).toEqual({});

		await recordVerifiedExternalAgentMcpExecution(
			db,
			{
				...input,
				id: "stale",
				targetId: "stale-call",
				occurredAt: daysAgo(10),
			},
			true,
		);
		expect(reads).toEqual({ recent: 1, old: 1 });
	});

	it("revokes MCP authorization immediately but preserves historical execution proof", async () => {
		const db = fixture();
		const actor = await principal(db);
		const run = await openExternalAgentSession(db, sessionInput(actor.id));
		const credential = await recordExternalAgentMcpCredential(db, {
			id: "00000000-0000-4000-8000-000000000040",
			organizationId: ORG,
			principalId: actor.id,
			sessionId: run.id,
			clientRecordId: "aih-client-record-1",
			mcpServerId: "aih-server-1",
			mcpServerUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			issuedAt: NOW,
			expiresAt: "2026-07-20T01:00:00.000Z",
		});
		expect(
			await recordExternalAgentMcpCredential(db, {
				id: "00000000-0000-4000-8000-000000000049",
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
				clientRecordId: "aih-client-record-1",
				mcpServerId: "aih-server-1",
				mcpServerUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				issuedAt: NOW,
				expiresAt: "2026-07-20T01:00:00.000Z",
			}),
		).toEqual(credential);
		const markAttempt = (attemptedAt: string) =>
			markExternalAgentMcpCredentialCleanupAttempted(db, {
				clientRecordIds: [credential.clientRecordId],
				attemptedAt,
			});
		const cleanupAttempt = async () => {
			const [row] = await db
				.select({
					attemptedAt: externalAgentMcpCredentials.providerCleanupAttemptedAt,
				})
				.from(externalAgentMcpCredentials)
				.where(eq(externalAgentMcpCredentials.id, credential.id));
			return row?.attemptedAt;
		};
		await markAttempt(NOW);
		await markAttempt("2026-07-20T00:00:59.999Z");
		expect(await cleanupAttempt()).toBe(NOW);
		await markAttempt("2026-07-20T00:01:00.000Z");
		expect(await cleanupAttempt()).toBe("2026-07-20T00:01:00.000Z");
		expect(
			await resolveAuthorizedExternalAgentMcpSession(db, {
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
				clientRecordId: credential.clientRecordId,
				now: "2026-07-20T00:01:00.000Z",
			}),
		).not.toBeNull();

		await revokeExternalAgentMcpCredential(db, {
			organizationId: ORG,
			principalId: actor.id,
			sessionId: run.id,
			clientRecordId: credential.clientRecordId,
			revokedAt: "2026-07-20T00:02:00.000Z",
		});
		expect(
			await resolveAuthorizedExternalAgentMcpSession(db, {
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
				clientRecordId: credential.clientRecordId,
				now: "2026-07-20T00:02:01.000Z",
			}),
		).toBeNull();
		await recordExternalAgentKnowledgeDisposition(db, {
			organizationId: ORG,
			principalId: actor.id,
			sessionId: run.id,
			disposition: {
				type: "no_handoff",
				idempotencyKey: "credential-revocation-test",
				workItemId: "00000000-0000-4000-8000-000000000098",
				reason: "Credential lifecycle test has no reusable knowledge.",
				recordedAt: "2026-07-20T00:02:30.000Z",
			},
		});
		await endExternalAgentSession(db, {
			organizationId: ORG,
			principalId: actor.id,
			sessionId: run.id,
			endedAt: "2026-07-20T00:03:00.000Z",
		});

		const historical = await recordVerifiedExternalAgentMcpExecution(db, {
			id: "00000000-0000-4000-8000-000000000041",
			organizationId: ORG,
			principalId: actor.id,
			sessionId: run.id,
			clientRecordId: credential.clientRecordId,
			targetId: "execution-before-revocation",
			occurredAt: "2026-07-20T00:01:30.000Z",
		});
		expect(historical.targetId).toBe("execution-before-revocation");
		await expect(
			recordVerifiedExternalAgentMcpExecution(db, {
				id: "00000000-0000-4000-8000-000000000042",
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
				clientRecordId: credential.clientRecordId,
				targetId: "execution-after-revocation",
				occurredAt: "2026-07-20T00:02:30.000Z",
			}),
		).rejects.toMatchObject<Partial<ExternalAgentIdentityError>>({
			reason: "credential_inactive",
		});
	});

	it("selects the newest active MCP client for reuse", async () => {
		const db = fixture();
		const actor = await principal(db);
		const run = await openExternalAgentSession(db, sessionInput(actor.id));
		for (const [id, clientRecordId, issuedAt] of [
			["00000000-0000-4000-8000-000000000040", "client-old", NOW],
			["00000000-0000-4000-8000-000000000041", "client-new", LATER],
		] as const) {
			await recordExternalAgentMcpCredential(db, {
				id,
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
				clientRecordId,
				mcpServerId: "aih-server-1",
				mcpServerUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				issuedAt,
				expiresAt: "2026-07-20T01:00:00.000Z",
			});
		}

		const active = await listActiveExternalAgentMcpCredentials(db, {
			organizationId: ORG,
			principalId: actor.id,
			sessionId: run.id,
			mcpServerId: "aih-server-1",
		});
		expect(active.map((row) => row.clientRecordId)).toEqual([
			"client-new",
			"client-old",
		]);
	});

	it("fences concurrent MCP issuance and permits takeover only after expiry", async () => {
		const db = fixture();
		const actor = await principal(db);
		const run = await openExternalAgentSession(db, sessionInput(actor.id));
		const target = {
			organizationId: ORG,
			principalId: actor.id,
			sessionId: run.id,
			mcpServerId: "aih-server-1",
		};
		expect(
			await acquireExternalAgentMcpIssuanceLease(db, {
				...target,
				id: "lease-1",
				ownerToken: "owner-1",
				now: NOW,
				expiresAt: LATER,
			}),
		).toBe(true);
		expect(
			await acquireExternalAgentMcpIssuanceLease(db, {
				...target,
				id: "lease-2",
				ownerToken: "owner-2",
				now: NOW,
				expiresAt: LATER,
			}),
		).toBe(false);
		expect(
			await acquireExternalAgentMcpIssuanceLease(db, {
				...target,
				id: "lease-2",
				ownerToken: "owner-2",
				now: "2026-07-20T00:06:00.000Z",
				expiresAt: "2026-07-20T00:11:00.000Z",
			}),
		).toBe(true);
		await releaseExternalAgentMcpIssuanceLease(db, {
			...target,
			ownerToken: "owner-1",
		});
		const credentialInput = {
			id: "00000000-0000-4000-8000-000000000042",
			...target,
			clientRecordId: "client-fenced",
			mcpServerUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			issuedAt: "2026-07-20T00:06:00.000Z",
			expiresAt: "2026-07-20T00:16:00.000Z",
		};
		await expect(
			recordExternalAgentMcpCredentialUnderLease(db, {
				...credentialInput,
				leaseOwnerToken: "owner-1",
				leaseNow: "2026-07-20T00:06:00.000Z",
			}),
		).rejects.toThrow("no longer owns");
		await recordExternalAgentMcpCredentialUnderLease(db, {
			...credentialInput,
			leaseOwnerToken: "owner-2",
			leaseNow: "2026-07-20T00:06:00.000Z",
		});
		await expect(
			refreshExternalAgentMcpCredentialUnderLease(db, {
				organizationId: ORG,
				principalId: actor.id,
				sessionId: run.id,
				mcpServerId: target.mcpServerId,
				clientRecordId: credentialInput.clientRecordId,
				issuedAt: "2026-07-20T00:07:00.000Z",
				expiresAt: "2026-07-20T00:17:00.000Z",
				leaseOwnerToken: "owner-1",
				leaseNow: "2026-07-20T00:07:00.000Z",
			}),
		).rejects.toThrow("no longer owns");
	});

	it("rejects self-review plus derived reviewer and subject sessions", async () => {
		const db = fixture();
		const actor = await principal(db);
		const run = await openExternalAgentSession(db, sessionInput(actor.id));
		const proof = await execution(db, {
			principalId: actor.id,
			sessionId: run.id,
		});
		await expect(
			recordExternalAgentReviewEvidence(
				db,
				reviewInput(proof.id, {
					reviewerPrincipalType: "external_agent",
					reviewerPrincipalId: actor.id,
					reviewerSessionId: run.id,
				}),
			),
		).rejects.toMatchObject<Partial<ExternalAgentIdentityError>>({
			reason: "review_conflict",
		});

		const derivedReviewer = await createExternalAgentPrincipal(db, {
			id: "00000000-0000-4000-8000-000000000011",
			organizationId: ORG,
			key: "derived-reviewer",
			displayName: "Derived reviewer",
			credentialBindingType: "api_key",
			credentialBindingId: "key-derived-reviewer",
			createdByType: "user",
			createdById: "owner-1",
			createdAt: NOW,
		});
		const derivedReviewerRun = await openExternalAgentSession(db, {
			...sessionInput(derivedReviewer.id),
			id: "00000000-0000-4000-8000-000000000021",
			externalSessionKey: "codex:derived-reviewer",
			identitySource: "derived",
		});
		await expect(
			recordExternalAgentReviewEvidence(
				db,
				reviewInput(proof.id, {
					reviewerPrincipalType: "external_agent",
					reviewerPrincipalId: derivedReviewer.id,
					reviewerSessionId: derivedReviewerRun.id,
				}),
			),
		).rejects.toMatchObject<Partial<ExternalAgentIdentityError>>({
			reason: "review_conflict",
		});

		const derivedDb = fixture();
		const derivedActor = await principal(derivedDb);
		const derivedRun = await openExternalAgentSession(derivedDb, {
			...sessionInput(derivedActor.id),
			identitySource: "derived",
		});
		const derivedProof = await execution(derivedDb, {
			principalId: derivedActor.id,
			sessionId: derivedRun.id,
		});
		await expect(
			recordExternalAgentReviewEvidence(
				derivedDb,
				reviewInput(derivedProof.id),
			),
		).rejects.toMatchObject<Partial<ExternalAgentIdentityError>>({
			reason: "review_conflict",
		});
	});

	it("counts one stable external reviewer across immutable sessions", async () => {
		const db = fixture();
		const actor = await principal(db);
		const subjectRun = await openExternalAgentSession(
			db,
			sessionInput(actor.id),
		);
		const proof = await execution(db, {
			principalId: actor.id,
			sessionId: subjectRun.id,
		});
		const reviewer = await createExternalAgentPrincipal(db, {
			id: "00000000-0000-4000-8000-000000000011",
			organizationId: ORG,
			key: "reviewer-agent",
			displayName: "Reviewer agent",
			credentialBindingType: "api_key",
			credentialBindingId: "key-reviewer",
			createdByType: "user",
			createdById: "owner-1",
			createdAt: NOW,
		});
		const firstReviewRun = await openExternalAgentSession(db, {
			...sessionInput(reviewer.id),
			id: "00000000-0000-4000-8000-000000000021",
			externalSessionKey: "codex:review-1",
		});
		const secondReviewRun = await openExternalAgentSession(db, {
			...sessionInput(reviewer.id),
			id: "00000000-0000-4000-8000-000000000022",
			externalSessionKey: "codex:review-2",
		});
		const first = await recordExternalAgentReviewEvidence(
			db,
			reviewInput(proof.id, {
				reviewerPrincipalType: "external_agent",
				reviewerPrincipalId: reviewer.id,
				reviewerSessionId: firstReviewRun.id,
			}),
		);
		expect(first.reviewerPrincipalId).toBe(reviewer.id);
		await expect(
			recordExternalAgentReviewEvidence(
				db,
				reviewInput(proof.id, {
					reviewerPrincipalType: "external_agent",
					reviewerPrincipalId: reviewer.id,
					reviewerSessionId: secondReviewRun.id,
				}),
			),
		).rejects.toMatchObject<Partial<ExternalAgentIdentityError>>({
			reason: "review_conflict",
		});
	});

	it("keeps subject-authored attributions visible but reputation-ineligible", async () => {
		const db = fixture();
		const actor = await principal(db);
		const run = await openExternalAgentSession(db, sessionInput(actor.id));
		const id = "00000000-0000-4000-8000-000000000030";
		await db.insert(externalAgentAttributions).values({
			id,
			organizationId: ORG,
			principalId: actor.id,
			sessionId: run.id,
			targetType: "commit",
			targetId: "subject-asserted-commit",
			role: "executor",
			metadata: { reputationContext: REVIEW_CONTEXT },
			occurredAt: NOW,
		});
		expect(await readExternalAgentAttributionById(db, ORG, id)).toMatchObject({
			id,
		});
		await expect(
			recordExternalAgentReviewEvidence(db, reviewInput(id)),
		).rejects.toThrow(/Only Tedix-certified/);
	});

	it("requires exact immutable execution context and exact version queries", async () => {
		const preparedQueries: string[] = [];
		const db = fixture((query) => preparedQueries.push(query));
		const actor = await principal(db);
		const run = await openExternalAgentSession(db, sessionInput(actor.id));
		const proof = await execution(db, {
			principalId: actor.id,
			sessionId: run.id,
		});
		await expect(
			recordExternalAgentReviewEvidence(
				db,
				reviewInput(proof.id, {
					context: { ...REVIEW_CONTEXT, repositoryVersion: "sha:other" },
				}),
			),
		).rejects.toMatchObject<Partial<ExternalAgentIdentityError>>({
			reason: "review_conflict",
		});
		await recordExternalAgentReviewEvidence(db, reviewInput(proof.id));
		await recordExternalAgentReviewEvidence(
			db,
			reviewInput(proof.id, {
				id: "00000000-0000-4000-8000-000000000032",
				reviewerPrincipalId: "reviewer-2",
				score: 0.8,
				evidenceRefs: ["artifact://review-2"],
			}),
		);
		const exact = await getExternalAgentContextualReputation(db, {
			organizationId: ORG,
			subjectPrincipalId: actor.id,
			context: {
				...REVIEW_CONTEXT,
				harness: run.harness,
				harnessVersion: run.harnessVersion,
				modelProvider: run.modelProvider,
				modelId: run.modelId,
				modelVersion: run.modelVersion,
			},
			now: LATER,
			halfLifeDays: 90,
		});
		expect(preparedQueries.at(-1)).toContain("external_agent_attributions");
		expect(exact.rawReviewCount).toBe(2);
		expect(exact.reviewedExecutions).toBe(1);
		expect(exact.distinctReviewerPrincipals).toBe(2);
		expect(exact.weightedMeanScore).toBeCloseTo(0.8);
		const otherVersion = await getExternalAgentContextualReputation(db, {
			organizationId: ORG,
			subjectPrincipalId: actor.id,
			now: LATER,
			halfLifeDays: 90,
			context: {
				...exact.context,
				repositoryVersion: "sha:other",
			},
		});
		expect(otherVersion.rawReviewCount).toBe(0);
	});

	it("decays stale positive evidence in absolute effective sample size", async () => {
		const db = fixture();
		const actor = await principal(db);
		const old = "2026-01-01T00:00:00.000Z";
		const run = await openExternalAgentSession(db, {
			...sessionInput(actor.id),
			startedAt: old,
		});
		for (let index = 0; index < 5; index += 1) {
			const proof = await execution(db, {
				principalId: actor.id,
				sessionId: run.id,
				id: crypto.randomUUID(),
				targetId: `old-execution-${index}`,
				occurredAt: old,
			});
			await recordExternalAgentReviewEvidence(
				db,
				reviewInput(proof.id, {
					id: crypto.randomUUID(),
					evidenceRefs: [`artifact://old-${index}`],
					occurredAt: old,
				}),
			);
		}
		const result = await getExternalAgentContextualReputation(db, {
			organizationId: ORG,
			subjectPrincipalId: actor.id,
			context: {
				...REVIEW_CONTEXT,
				harness: run.harness,
				harnessVersion: run.harnessVersion,
				modelProvider: run.modelProvider,
				modelId: run.modelId,
				modelVersion: run.modelVersion,
			},
			now: "2026-07-20T00:00:00.000Z",
			halfLifeDays: 30,
		});
		expect(result.reviewedExecutions).toBe(5);
		expect(result.effectiveSampleSize).toBeLessThan(1);
		expect(result.status).toBe("insufficient");
	});

	it("keeps old critical negatives blocking until explicit remediation", async () => {
		const db = fixture();
		const actor = await principal(db);
		const old = "2026-01-01T00:00:00.000Z";
		const run = await openExternalAgentSession(db, {
			...sessionInput(actor.id),
			startedAt: old,
		});
		const proof = await execution(db, {
			principalId: actor.id,
			sessionId: run.id,
			occurredAt: old,
		});
		const negative = await recordExternalAgentReviewEvidence(
			db,
			reviewInput(proof.id, {
				outcome: "policy_violation",
				score: 0,
				policyViolationSeverity: 10,
				evidenceRefs: ["incident://critical-1"],
				occurredAt: old,
			}),
		);
		const query = {
			organizationId: ORG,
			subjectPrincipalId: actor.id,
			context: {
				...REVIEW_CONTEXT,
				harness: run.harness,
				harnessVersion: run.harnessVersion,
				modelProvider: run.modelProvider,
				modelId: run.modelId,
				modelVersion: run.modelVersion,
			},
			now: "2026-07-20T00:00:00.000Z",
			halfLifeDays: 30,
		};
		expect(
			(await getExternalAgentContextualReputation(db, query))
				.blockedByCriticalNegative,
		).toBe(true);
		await remediateExternalAgentReviewEvidence(db, {
			organizationId: ORG,
			reviewId: negative.id,
			evidenceRef: "artifact://remediation-1",
			resolvedByType: "user",
			resolvedById: "owner-1",
			resolvedAt: "2026-07-20T00:01:00.000Z",
		});
		expect(
			(await getExternalAgentContextualReputation(db, query))
				.blockedByCriticalNegative,
		).toBe(false);
	});
});

it("reads legacy proposer harnesses in one tenant-scoped set query", async () => {
	const statements: string[] = [];
	const db = fixture((sql) => statements.push(sql));
	const owner = await principal(db);
	const ids: string[] = [];
	for (let i = 0; i < 51; i++) {
		const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
		ids.push(id);
		await openExternalAgentSession(db, {
			...sessionInput(owner.id),
			id,
			externalSessionKey: `codex:proposer-${i}`,
		});
	}
	statements.length = 0;
	const rows = await buildExternalAgentSessionHarnessesByIdsStatement(db, {
		organizationId: ORG,
		sessionIds: [...ids, ...ids],
	});
	expect(rows).toHaveLength(51);
	expect(
		rows.every(
			(row) => row.harness === "codex" && row.principalId === owner.id,
		),
	).toBe(true);
	expect(statements).toHaveLength(1);
	expect(
		await buildExternalAgentSessionHarnessesByIdsStatement(db, {
			organizationId: "fictional-other-org",
			sessionIds: ids,
		}),
	).toEqual([]);
	expect(
		await buildExternalAgentSessionHarnessesByIdsStatement(db, {
			organizationId: ORG,
			sessionIds: [],
		}),
	).toEqual([]);
});
