import { createMigratedPostgres } from "../test/test-postgres";
import { coreTable, postgresClientView } from "../core-store/client";
import { buildExternalAgentSessionHarnessesByIdsStatement } from "./external-agent-identity/session-state";
import { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { renderLogsDbSchema } from "../../scripts/logs-db-schema";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../client";
import { configureLogStore } from "../log-stores";
import {
	externalAgentAttributions,
	externalAgentMcpCredentials,
} from "../schema/external-agent-identity";
import { auditEvents } from "../schema/audit-events";
import { workAttempts } from "../schema/work-attempts";
import { createD1Facade } from "../test/d1-facade";
import { readExternalAgentAttributionById } from "./external-agent-identity/attribution";
import { getExternalAgentContextualReputation } from "./external-agent-identity/contextual-reputation";
import {
	recordExternalAgentKnowledgeCheckpoint,
	recordExternalAgentKnowledgeDisposition,
} from "./external-agent-identity/knowledge-checkpoints";
import { endExternalAgentSession } from "./external-agent-identity/session-closeout";
import {
	acquireExternalAgentMcpIssuanceLease,
	refreshExternalAgentMcpCredentialUnderLease,
	recordExternalAgentMcpCredentialUnderLease,
	releaseExternalAgentMcpIssuanceLease,
} from "./external-agent-identity/mcp-credential-leases";
import { listActiveExternalAgentMcpCredentials } from "./external-agent-identity/mcp-credential-reads";
import { markExternalAgentMcpCredentialCleanupAttempted } from "./external-agent-identity/mcp-credential-reaping";
import {
	recordExternalAgentMcpCredential,
	resolveAuthorizedExternalAgentMcpSession,
	revokeExternalAgentMcpCredential,
} from "./external-agent-identity/mcp-credentials";
import { recordVerifiedExternalAgentMcpExecution } from "./external-agent-identity/mcp-executions";
import {
	createExternalAgentPrincipal,
	renameExternalAgentPrincipal,
	setExternalAgentPrincipalStatus,
} from "./external-agent-identity/principals";
import {
	listExternalAgentVerificationFixtures,
	setExternalAgentVerificationFixtureStatus,
} from "./external-agent-identity/verification-fixtures";
import {
	recordExternalAgentReviewEvidence,
	remediateExternalAgentReviewEvidence,
} from "./external-agent-identity/review-evidence";
import {
	hasExternalAgentSessionWorkAttempt,
	hasExternalAgentWorkAttempt,
} from "./external-agent-identity/session-reads";
import {
	openExternalAgentSession,
	resolveActiveExternalAgentSession,
} from "./external-agent-identity/sessions";

const ORG = "00000000-0000-4000-8000-000000000001";
const OTHER_ORG = "00000000-0000-4000-8000-000000000002";
const NOW = "2026-07-20T00:00:00.000Z";
const LATER = "2026-07-20T00:05:00.000Z";
const PRINCIPAL = "00000000-0000-4000-8000-000000000010";
const PRINCIPAL_2 = "00000000-0000-4000-8000-000000000011";
const PRINCIPAL_3 = "00000000-0000-4000-8000-000000000012";
const SESSION = "00000000-0000-4000-8000-000000000020";
const SESSION_2 = "00000000-0000-4000-8000-000000000021";
const SESSION_3 = "00000000-0000-4000-8000-000000000022";
const WORK_ITEM = "00000000-0000-4000-8000-000000000099";
const IDS = { organizationId: ORG, principalId: PRINCIPAL, sessionId: SESSION };
const CONFLICT = { reason: "review_conflict" };

async function fixture(observe?: (query: string) => void): Promise<DbClient> {
	const { db, engine, close } = await createMigratedPostgres(observe);
	onTestFinished(close);
	// These cases seed Attempts to test identity matching, independently of admission.
	await engine.exec(`
  DROP TRIGGER work_attempt_admission_insert_guard ON work_attempts;
  INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Example', 'example'), ('${OTHER_ORG}', 'Other', 'other');
  INSERT INTO work_items (id, org_id, title, disposition, created_at, updated_at, admission_spec_revision) VALUES ('${WORK_ITEM}', '${ORG}', 'Example', 'proposed', '${NOW}', '${NOW}', 'fixture-revision');
 `);
	for (const id of ["key-1", "key-derived-reviewer", "key-reviewer"])
		await engine.query(
			"INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview, status) VALUES ($1, $2, $1, $1, $1, 'active')",
			[id, ORG],
		);
	return db;
}

function principal(
	db: DbClient,
	overrides: Partial<Parameters<typeof createExternalAgentPrincipal>[1]> = {},
) {
	return createExternalAgentPrincipal(db, {
		id: PRINCIPAL,
		organizationId: ORG,
		key: "codex-primary",
		displayName: "Codex primary",
		credentialBindingType: "api_key",
		credentialBindingId: "key-1",
		createdByType: "user",
		createdById: "owner-1",
		createdAt: NOW,
		...overrides,
	});
}

/** A second principal bound to one of the fixture's other API keys. */
function otherPrincipal(
	db: DbClient,
	id: string,
	bindingId: string,
	metadata: Record<string, boolean> = {},
) {
	return principal(db, {
		id,
		key: bindingId,
		displayName: bindingId,
		credentialBindingId: bindingId,
		metadata,
	});
}

function sessionInput(principalId: string) {
	return {
		id: SESSION,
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

function session(
	db: DbClient,
	principalId = PRINCIPAL,
	overrides: Partial<Parameters<typeof openExternalAgentSession>[1]> = {},
) {
	return openExternalAgentSession(db, {
		...sessionInput(principalId),
		...overrides,
	});
}

function resolveSession(
	db: DbClient,
	principalId = PRINCIPAL,
	sessionId = SESSION,
) {
	return resolveActiveExternalAgentSession(db, {
		organizationId: ORG,
		principalId,
		sessionId,
	});
}

function attempt(
	db: DbClient,
	state: "running" | "finished",
	sessionId = SESSION,
) {
	return db.insert(coreTable(db, workAttempts)).values({
		id: "00000000-0000-4000-8000-000000000096",
		workItemId: WORK_ITEM,
		orgId: ORG,
		executorType: "external_agent",
		executorId: PRINCIPAL,
		executorSessionId: sessionId,
		externalSessionKey:
			sessionId === SESSION ? "codex:thread-1" : "codex:thread-2",
		runtimeState: state,
		...(state === "finished"
			? { outcome: "succeeded" as const, finishedAt: NOW }
			: {}),
		attemptNumber: 1,
		startedAt: NOW,
		heartbeatAt: NOW,
		metadata: {},
	});
}

function credential(
	db: DbClient,
	overrides: Partial<
		Parameters<typeof recordExternalAgentMcpCredential>[1]
	> = {},
) {
	return recordExternalAgentMcpCredential(db, {
		id: "00000000-0000-4000-8000-000000000040",
		...IDS,
		clientRecordId: "aih-client-record-1",
		mcpServerId: "aih-server-1",
		mcpServerUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
		issuedAt: NOW,
		expiresAt: "2026-07-20T01:00:00.000Z",
		...overrides,
	});
}

function logPartition(
	id: string,
	state: string,
	fromTs: string,
	toTs: string | null,
	onPrepare?: (query: string) => void,
) {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec(renderLogsDbSchema());
	sqlite
		.prepare("INSERT INTO log_partition VALUES (?, ?, ?, ?, ?)")
		.run(id, state, fromTs, toTs, fromTs);
	return { sqlite, binding: createD1Facade(sqlite, { onPrepare }) };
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
		id?: string;
		targetId?: string;
		occurredAt?: string;
		principalId?: string;
		sessionId?: string;
	} = {},
) {
	const [proof] = await db
		.insert(coreTable(db, externalAgentAttributions))
		.values({
			id: options.id ?? "00000000-0000-4000-8000-000000000030",
			organizationId: ORG,
			principalId: options.principalId ?? PRINCIPAL,
			sessionId: options.sessionId ?? SESSION,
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

function reputationQuery(
	run: Awaited<ReturnType<typeof openExternalAgentSession>>,
	overrides: { now?: string; halfLifeDays?: number } = {},
) {
	return {
		organizationId: ORG,
		subjectPrincipalId: run.principalId,
		context: {
			...REVIEW_CONTEXT,
			harness: run.harness,
			harnessVersion: run.harnessVersion,
			modelProvider: run.modelProvider,
			modelId: run.modelId,
			modelVersion: run.modelVersion,
		},
		now: NOW,
		halfLifeDays: 30,
		...overrides,
	};
}

describe("external-agent identity", () => {
	it("matches knowledge Work Item checkouts by the full external-agent identity", async () => {
		const db = await fixture();
		await principal(db);
		await session(db);
		await attempt(db, "finished");
		const identity = { ...IDS, workItemId: WORK_ITEM };
		await expect(hasExternalAgentWorkAttempt(db, identity)).resolves.toBe(true);
		await expect(
			hasExternalAgentSessionWorkAttempt(db, identity),
		).resolves.toBe(true);
		await expect(
			hasExternalAgentSessionWorkAttempt(db, { ...IDS, sessionId: SESSION_2 }),
		).resolves.toBe(false);
		for (const mismatch of [
			{ organizationId: OTHER_ORG },
			{ workItemId: "00000000-0000-4000-8000-000000000098" },
			{ principalId: PRINCIPAL_2 },
			{ sessionId: SESSION_2 },
		])
			await expect(
				hasExternalAgentWorkAttempt(db, { ...identity, ...mismatch }),
			).resolves.toBe(false);
	});

	it("lets an agent suspend and reactivate only another verification fixture", async () => {
		const db = await fixture();
		const agent = await principal(db);
		const target = await otherPrincipal(db, PRINCIPAL_2, "key-reviewer", {
			verificationFixture: true,
		});
		const real = await otherPrincipal(db, PRINCIPAL_3, "key-derived-reviewer");
		const targetRun = await session(db, target.id, {
			id: SESSION_2,
			externalSessionKey: "codex:fixture",
		});
		const realRun = await session(db, real.id, {
			id: SESSION_3,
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
			resolveSession(db, target.id, targetRun.id),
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
			resolveSession(db, real.id, realRun.id),
		).resolves.not.toBeNull();
		const audit = await db.select().from(coreTable(db, auditEvents));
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

	it("keeps one stable principal per binding and renames only its display name", async () => {
		const db = await fixture();
		const first = await principal(db);
		expect((await principal(db, { id: PRINCIPAL_2 })).id).toBe(first.id);
		await expect(
			principal(db, { id: PRINCIPAL_3, key: "impersonator" }),
		).rejects.toMatchObject({ reason: "binding_conflict" });
		const rename = (organizationId: string) =>
			renameExternalAgentPrincipal(db, {
				organizationId,
				principalId: first.id,
				displayName: "Local coding agents (ada@laptop)",
				updatedAt: LATER,
			});
		await expect(rename(ORG)).resolves.toMatchObject({
			id: first.id,
			key: first.key,
			displayName: "Local coding agents (ada@laptop)",
		});
		await expect(rename(OTHER_ORG)).rejects.toMatchObject({
			reason: "principal_not_found",
		});
	});

	it("arbitrates concurrent opens and reopens without writes until suspension ends the session", async () => {
		const queries: string[] = [];
		const db = await fixture((query) => queries.push(query));
		await principal(db);
		const input = sessionInput(PRINCIPAL);
		const [first, second] = await Promise.all([
			openExternalAgentSession(db, input),
			openExternalAgentSession(db, { ...input, id: crypto.randomUUID() }),
		]);
		expect(second).toEqual(first);
		await expect(
			openExternalAgentSession(db, {
				...input,
				id: crypto.randomUUID(),
				modelVersion: "changed-under-same-session",
			}),
		).rejects.toMatchObject({ reason: "immutable_session_conflict" });
		queries.length = 0;
		expect(
			await openExternalAgentSession(db, { ...input, id: crypto.randomUUID() }),
		).toEqual(first);
		expect(queries.length).toBeGreaterThan(0);
		expect(queries.every((query) => /^\s*select\b/i.test(query))).toBe(true);
		await expect(resolveSession(db)).resolves.toMatchObject({
			principal: { id: PRINCIPAL, status: "active" },
			session: { id: SESSION, externalSessionKey: input.externalSessionKey },
		});

		const setStatus = (status: "active" | "suspended", updatedAt: string) =>
			setExternalAgentPrincipalStatus(db, {
				organizationId: ORG,
				principalId: PRINCIPAL,
				status,
				updatedAt,
			});
		await setStatus("suspended", LATER);
		await expect(resolveSession(db)).resolves.toBeNull();
		await expect(openExternalAgentSession(db, input)).rejects.toMatchObject({
			reason: "principal_inactive",
		});
		await setStatus("active", "2026-07-20T00:06:00.000Z");
		await expect(
			openExternalAgentSession(db, {
				...input,
				id: "00000000-0000-4000-8000-000000000025",
				startedAt: "2026-07-20T00:06:00.000Z",
			}),
		).rejects.toMatchObject({ reason: "session_ended" });
	});

	it("records bounded idempotent knowledge checkpoints and immutable disposition", async () => {
		const db = await fixture();
		await principal(db);
		await session(db);
		const checkpoint = {
			idempotencyKey: "checkpoint-1",
			workItemId: "00000000-0000-4000-8000-000000000097",
			summary: "Confirmed the session lifecycle boundary.",
			evidenceRefs: ["commit:abc"],
			artifactRef: null,
			recordedAt: NOW,
		};
		expect(
			await recordExternalAgentKnowledgeCheckpoint(db, { ...IDS, checkpoint }),
		).toEqual(checkpoint);
		expect(
			await recordExternalAgentKnowledgeCheckpoint(db, {
				...IDS,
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
				...IDS,
				disposition,
			}),
		).toEqual(disposition);
		expect(
			await recordExternalAgentKnowledgeDisposition(db, {
				...IDS,
				disposition: { ...disposition, recordedAt: NOW },
			}),
		).toEqual(disposition);
		await expect(
			recordExternalAgentKnowledgeDisposition(db, {
				...IDS,
				disposition: { ...disposition, reason: "Conflicting reason." },
			}),
		).rejects.toMatchObject({ reason: "knowledge_disposition_conflict" });
	});

	it("ends sessions permanently", async () => {
		const db = await fixture();
		await principal(db);
		const input = sessionInput(PRINCIPAL);
		await openExternalAgentSession(db, input);
		const end = () => endExternalAgentSession(db, { ...IDS, endedAt: LATER });
		await expect(end()).rejects.toMatchObject({
			reason: "knowledge_disposition_required",
		});
		await recordExternalAgentKnowledgeDisposition(db, {
			...IDS,
			disposition: {
				type: "no_handoff",
				idempotencyKey: "end-test",
				workItemId: WORK_ITEM,
				reason: "Test session contains no reusable knowledge.",
				recordedAt: NOW,
			},
		});
		await attempt(db, "running");
		await expect(end()).rejects.toMatchObject({
			reason: "active_work_item_attempt",
		});
		await db
			.update(coreTable(db, workAttempts))
			.set({
				runtimeState: "finished",
				outcome: "succeeded",
				finishedAt: LATER,
				version: 2,
			})
			.where(eq(workAttempts.executorSessionId, SESSION));
		expect((await end()).status).toBe("ended");
		await expect(
			openExternalAgentSession(db, {
				...input,
				id: "00000000-0000-4000-8000-000000000023",
				startedAt: LATER,
			}),
		).rejects.toMatchObject({ reason: "session_ended" });
	});

	it("atomically ends and idempotently replays only a zero-work session", async () => {
		const db = await fixture();
		await principal(db);
		await session(db);
		const zeroWorkDisposition = {
			idempotencyKey: "diagnostic-session-v1",
			reason: "The session never acquired a Work Item checkout.",
		};
		const end = (
			sessionId = SESSION,
			disposition = zeroWorkDisposition,
			endedAt = LATER,
		) =>
			endExternalAgentSession(db, {
				...IDS,
				sessionId,
				endedAt,
				zeroWorkDisposition: disposition,
			});
		expect(await end(SESSION, zeroWorkDisposition, NOW)).toMatchObject({
			status: "ended",
			metadata: {
				knowledgeLifecycle: {
					disposition: { type: "zero_work", ...zeroWorkDisposition },
				},
			},
		});
		await expect(end()).resolves.toMatchObject({
			status: "ended",
			endedAt: NOW,
		});
		await expect(
			end(SESSION, { ...zeroWorkDisposition, reason: "A conflicting replay." }),
		).rejects.toMatchObject({ reason: "knowledge_disposition_conflict" });

		// Any checkout history, even a finished one, rules out a zero-work close.
		await session(db, PRINCIPAL, {
			id: SESSION_2,
			externalSessionKey: "codex:thread-2",
		});
		await attempt(db, "finished", SESSION_2);
		await expect(end(SESSION_2)).rejects.toMatchObject({
			reason: "knowledge_disposition_conflict",
		});
	});

	it("commits one credential-authenticated MCP receipt across retries and rotation", async () => {
		const db = await fixture();
		await principal(db);
		await session(db);
		const now = new Date().toISOString();
		const { clientRecordId } = await credential(db, { expiresAt: now });
		const input: Parameters<typeof recordVerifiedExternalAgentMcpExecution>[1] =
			{
				...IDS,
				id: "receipt",
				clientRecordId,
				targetId: "call",
				metadata: { tool: { name: "test-tool" } },
				occurredAt: now,
			};
		const write = (overrides: Partial<typeof input> = {}, routeToLogs = true) =>
			recordVerifiedExternalAgentMcpExecution(
				db,
				{ ...input, ...overrides },
				routeToLogs,
			);
		const read = (id: string, organizationId = ORG) =>
			readExternalAgentAttributionById(db, organizationId, id);
		const legacy = await write({ id: "legacy", targetId: "legacy" }, false);
		const first = logPartition("first", "active", now, null);
		configureLogStore(
			db,
			{ LOGS_DB: first.binding },
			[],
			postgresClientView(db),
		);
		expect(await write({ id: "retry", targetId: legacy.targetId })).toEqual(
			legacy,
		);

		await expect(
			write({ clientRecordId: "wrong-credential" }),
		).rejects.toMatchObject({ reason: "credential_inactive" });
		expect(await read(input.id)).toBeUndefined();

		first.sqlite
			.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON external_agent_attributions
			BEGIN SELECT RAISE(ABORT, 'destination unavailable'); END;`);
		await expect(write()).rejects.toThrow();
		expect(await read(input.id)).toBeUndefined();
		first.sqlite.exec("DROP TRIGGER reject_receipt");

		const [receipt, duplicate] = await Promise.all([
			write(),
			write({ id: "concurrent" }),
		]);
		expect(duplicate).toEqual(receipt);
		expect(
			await db.select().from(coreTable(db, externalAgentAttributions)),
		).toEqual([legacy]);
		expect(await read(receipt.id)).toEqual(receipt);
		expect(await read(receipt.id, OTHER_ORG)).toBeUndefined();

		// Reviewable receipts stay in core; plain receipts cannot be reviewed.
		const reputationMetadata = { reputationContext: REVIEW_CONTEXT };
		const reviewable = await write({
			id: "reviewable",
			targetId: "reviewable",
			metadata: reputationMetadata,
		});
		expect(
			await db
				.select()
				.from(coreTable(db, externalAgentAttributions))
				.where(eq(externalAgentAttributions.id, reviewable.id)),
		).toEqual([reviewable]);
		await expect(
			recordExternalAgentReviewEvidence(db, reviewInput(reviewable.id)),
		).resolves.toMatchObject({ executionAttributionId: reviewable.id });
		await expect(
			recordExternalAgentReviewEvidence(db, reviewInput(receipt.id)),
		).rejects.toMatchObject(CONFLICT);

		const crossRoute = { id: "direct-race", targetId: "cross-route" };
		const race = await Promise.allSettled([
			write(crossRoute),
			write({ ...crossRoute, id: "core-race", metadata: reputationMetadata }),
		]);
		expect(race.filter((result) => result.status === "fulfilled")).toHaveLength(
			1,
		);
		expect(
			[await read("direct-race"), await read("core-race")].filter(Boolean),
		).toHaveLength(1);

		first.sqlite
			.prepare("UPDATE log_partition SET state = 'sealed', to_ts = ?")
			.run(now);
		await expect(
			write({ id: "stale-writer", targetId: "new-call" }),
		).rejects.toThrow("destination did not commit");
		const next = logPartition("next", "active", now, null);
		configureLogStore(db, { LOGS_DB: next.binding, LOGS_DB_1: first.binding });
		expect(await write({ id: "after-rotation" })).toEqual(receipt);
		expect(
			await write(
				{
					id: "after-rollback",
					occurredAt: new Date(Date.now() - 30 * 86_400_000).toISOString(),
				},
				false,
			),
		).toEqual(receipt);
		expect(
			next.sqlite.prepare("SELECT id FROM external_agent_attributions").all(),
		).toEqual([]);
	});

	it("reads only the log partitions that can hold a new MCP receipt", async () => {
		const db = await fixture();
		await principal(db);
		await session(db);
		const daysAgo = (days: number) =>
			new Date(Date.now() - days * 86_400_000).toISOString();
		const { clientRecordId } = await credential(db, { expiresAt: daysAgo(-1) });
		const reads: Record<string, number> = {};
		const partition = (id: string, state: string, toTs: string | null) =>
			logPartition(id, state, daysAgo(30), toTs, (query) => {
				if (
					/^\s*select/i.test(query) &&
					query.includes('"external_agent_attributions"')
				)
					reads[id] = (reads[id] ?? 0) + 1;
			}).binding;
		configureLogStore(
			db,
			{
				LOGS_DB: partition("active", "active", null),
				LOGS_DB_1: partition("recent", "sealed", daysAgo(0)),
				LOGS_DB_2: partition("old", "sealed", daysAgo(3)),
			},
			[],
			postgresClientView(db),
		);
		const input = {
			...IDS,
			id: "receipt",
			clientRecordId,
			targetId: "call",
			occurredAt: daysAgo(0),
		};

		await recordVerifiedExternalAgentMcpExecution(db, input, true);
		expect(reads).toEqual({ recent: 1 });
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

	it("retries a credential insert once after a Postgres connection failure", async () => {
		const failures = [
			Object.assign(new Error("connection failure"), { code: "08006" }),
			Object.assign(new Error("relation missing"), { code: "42P01" }),
		];
		let fail: Error | undefined;
		const db = await fixture((query) => {
			if (
				!fail ||
				!/^insert into "external_agent_mcp_credentials"/i.test(query)
			)
				return;
			const error = fail;
			fail = undefined;
			throw error;
		});
		const stored = async (clientRecordId: string) =>
			(
				await db
					.select()
					.from(coreTable(db, externalAgentMcpCredentials))
					.where(eq(externalAgentMcpCredentials.clientRecordId, clientRecordId))
			).length;
		await principal(db);
		await session(db);
		fail = failures[0];
		const issued = await credential(db);
		expect(fail).toBeUndefined();
		expect(await stored(issued.clientRecordId)).toBe(1);
		fail = failures[1];
		await expect(
			credential(db, { clientRecordId: "aih-client-record-2" }),
		).rejects.toThrow();
		expect(await stored("aih-client-record-2")).toBe(0);
	});

	it("revokes MCP authorization immediately but preserves historical execution proof", async () => {
		const db = await fixture();
		await principal(db);
		await session(db);
		const issued = await credential(db);
		expect(
			await credential(db, { id: "00000000-0000-4000-8000-000000000049" }),
		).toEqual(issued);
		const { clientRecordId } = issued;
		const markAttempt = (attemptedAt: string) =>
			markExternalAgentMcpCredentialCleanupAttempted(db, {
				clientRecordIds: [clientRecordId],
				attemptedAt,
			});
		const cleanupAttempt = async () =>
			(
				await db
					.select()
					.from(coreTable(db, externalAgentMcpCredentials))
					.where(eq(externalAgentMcpCredentials.id, issued.id))
			)[0]?.providerCleanupAttemptedAt;
		await markAttempt(NOW);
		await markAttempt("2026-07-20T00:00:59.999Z");
		expect(await cleanupAttempt()).toBe(NOW);
		await markAttempt("2026-07-20T00:01:00.000Z");
		expect(await cleanupAttempt()).toBe("2026-07-20T00:01:00.000Z");

		const authorized = (now: string) =>
			resolveAuthorizedExternalAgentMcpSession(db, {
				...IDS,
				clientRecordId,
				now,
			});
		expect(await authorized("2026-07-20T00:01:00.000Z")).not.toBeNull();
		await revokeExternalAgentMcpCredential(db, {
			...IDS,
			clientRecordId,
			revokedAt: "2026-07-20T00:02:00.000Z",
		});
		expect(await authorized("2026-07-20T00:02:01.000Z")).toBeNull();
		await recordExternalAgentKnowledgeDisposition(db, {
			...IDS,
			disposition: {
				type: "no_handoff",
				idempotencyKey: "credential-revocation-test",
				workItemId: "00000000-0000-4000-8000-000000000098",
				reason: "Credential lifecycle test has no reusable knowledge.",
				recordedAt: "2026-07-20T00:02:30.000Z",
			},
		});
		await endExternalAgentSession(db, {
			...IDS,
			endedAt: "2026-07-20T00:03:00.000Z",
		});

		const execute = (
			id: string,
			targetId: string,
			occurredAt: string,
			requestStartedAt?: string,
		) =>
			recordVerifiedExternalAgentMcpExecution(db, {
				...IDS,
				id,
				clientRecordId,
				targetId,
				occurredAt,
				requestStartedAt,
			});
		const started = "2026-07-20T00:01:30.000Z";
		const finished = "2026-07-20T00:03:30.000Z";
		const receipt = await execute("original", "in-flight", finished, started);
		expect(receipt.occurredAt).toBe(finished);
		expect(await execute("retry", "in-flight", finished, started)).toEqual(
			receipt,
		);
		await expect(
			execute(
				"00000000-0000-4000-8000-000000000042",
				"execution-after-revocation",
				"2026-07-20T00:02:30.000Z",
			),
		).rejects.toMatchObject({ reason: "credential_inactive" });
	});

	it("fences concurrent MCP issuance and reuses the newest active client", async () => {
		const db = await fixture();
		await principal(db);
		await session(db);
		const target = { ...IDS, mcpServerId: "aih-server-1" };
		const lease = (
			id: string,
			ownerToken: string,
			now: string,
			expiresAt: string,
		) =>
			acquireExternalAgentMcpIssuanceLease(db, {
				...target,
				id,
				ownerToken,
				now,
				expiresAt,
			});
		expect(await lease("lease-1", "owner-1", NOW, LATER)).toBe(true);
		expect(await lease("lease-2", "owner-2", NOW, LATER)).toBe(false);
		expect(
			await lease(
				"lease-2",
				"owner-2",
				"2026-07-20T00:06:00.000Z",
				"2026-07-20T00:11:00.000Z",
			),
		).toBe(true);
		await releaseExternalAgentMcpIssuanceLease(db, {
			...target,
			ownerToken: "owner-1",
		});
		await credential(db, { clientRecordId: "client-old" });
		const fenced = {
			id: "00000000-0000-4000-8000-000000000042",
			...target,
			clientRecordId: "client-fenced",
			mcpServerUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			issuedAt: "2026-07-20T00:06:00.000Z",
			expiresAt: "2026-07-20T00:16:00.000Z",
			leaseNow: "2026-07-20T00:06:00.000Z",
		};
		await expect(
			recordExternalAgentMcpCredentialUnderLease(db, {
				...fenced,
				leaseOwnerToken: "owner-1",
			}),
		).rejects.toThrow("no longer owns");
		await recordExternalAgentMcpCredentialUnderLease(db, {
			...fenced,
			leaseOwnerToken: "owner-2",
		});
		await expect(
			refreshExternalAgentMcpCredentialUnderLease(db, {
				...target,
				clientRecordId: fenced.clientRecordId,
				issuedAt: "2026-07-20T00:07:00.000Z",
				expiresAt: "2026-07-20T00:17:00.000Z",
				leaseOwnerToken: "owner-1",
				leaseNow: "2026-07-20T00:07:00.000Z",
			}),
		).rejects.toThrow("no longer owns");
		expect(
			(await listActiveExternalAgentMcpCredentials(db, target)).map(
				(row) => row.clientRecordId,
			),
		).toEqual(["client-fenced", "client-old"]);
	});

	it("rejects self, derived and repeat reviews of one execution", async () => {
		const db = await fixture();
		await principal(db);
		await session(db);
		const proof = await execution(db);
		const agentReview = (principalId: string, sessionId: string) =>
			recordExternalAgentReviewEvidence(
				db,
				reviewInput(proof.id, {
					reviewerPrincipalType: "external_agent",
					reviewerPrincipalId: principalId,
					reviewerSessionId: sessionId,
				}),
			);
		await expect(agentReview(PRINCIPAL, SESSION)).rejects.toMatchObject(
			CONFLICT,
		);

		await otherPrincipal(db, PRINCIPAL_2, "key-derived-reviewer");
		const derivedRun = await session(db, PRINCIPAL_2, {
			id: SESSION_2,
			externalSessionKey: "codex:derived-reviewer",
			identitySource: "derived",
		});
		expect(derivedRun.creditEligible).toBe(false);
		await expect(agentReview(PRINCIPAL_2, SESSION_2)).rejects.toMatchObject(
			CONFLICT,
		);

		// One stable reviewer counts once, whichever immutable session it uses.
		await otherPrincipal(db, PRINCIPAL_3, "key-reviewer");
		for (const [id, externalSessionKey] of [
			[SESSION_3, "codex:review-1"],
			["00000000-0000-4000-8000-000000000023", "codex:review-2"],
		])
			await session(db, PRINCIPAL_3, { id, externalSessionKey });
		expect(
			(await agentReview(PRINCIPAL_3, SESSION_3)).reviewerPrincipalId,
		).toBe(PRINCIPAL_3);
		await expect(
			agentReview(PRINCIPAL_3, "00000000-0000-4000-8000-000000000023"),
		).rejects.toMatchObject(CONFLICT);

		// A derived-identity executor's work is not reviewable either.
		const derivedProof = await execution(db, {
			id: "00000000-0000-4000-8000-000000000032",
			targetId: "derived-execution",
			principalId: PRINCIPAL_2,
			sessionId: SESSION_2,
		});
		await expect(
			recordExternalAgentReviewEvidence(db, reviewInput(derivedProof.id)),
		).rejects.toMatchObject(CONFLICT);

		// Subject-authored attributions stay readable but are not reviewable.
		const id = "00000000-0000-4000-8000-000000000031";
		await db.insert(coreTable(db, externalAgentAttributions)).values({
			...IDS,
			id,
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
		const db = await fixture();
		await principal(db);
		const run = await session(db);
		const proof = await execution(db);
		await expect(
			recordExternalAgentReviewEvidence(
				db,
				reviewInput(proof.id, {
					context: { ...REVIEW_CONTEXT, repositoryVersion: "sha:other" },
				}),
			),
		).rejects.toMatchObject(CONFLICT);
		await recordExternalAgentReviewEvidence(db, reviewInput(proof.id));
		await recordExternalAgentReviewEvidence(
			db,
			reviewInput(proof.id, {
				reviewerPrincipalId: "reviewer-2",
				score: 0.8,
				evidenceRefs: ["artifact://review-2"],
			}),
		);
		const query = reputationQuery(run, { now: LATER, halfLifeDays: 90 });
		const exact = await getExternalAgentContextualReputation(db, query);
		expect(exact.rawReviewCount).toBe(2);
		expect(exact.reviewedExecutions).toBe(1);
		expect(exact.distinctReviewerPrincipals).toBe(2);
		expect(exact.weightedMeanScore).toBeCloseTo(0.8);
		const otherVersion = await getExternalAgentContextualReputation(db, {
			...query,
			context: { ...query.context, repositoryVersion: "sha:other" },
		});
		expect(otherVersion.rawReviewCount).toBe(0);
	});

	it("decays stale positive evidence in absolute effective sample size", async () => {
		const db = await fixture();
		await principal(db);
		const old = "2026-01-01T00:00:00.000Z";
		const run = await session(db, PRINCIPAL, { startedAt: old });
		for (let index = 0; index < 5; index += 1) {
			const proof = await execution(db, {
				id: crypto.randomUUID(),
				targetId: `old-execution-${index}`,
				occurredAt: old,
			});
			await recordExternalAgentReviewEvidence(
				db,
				reviewInput(proof.id, {
					evidenceRefs: [`artifact://old-${index}`],
					occurredAt: old,
				}),
			);
		}
		const result = await getExternalAgentContextualReputation(
			db,
			reputationQuery(run),
		);
		expect(result.reviewedExecutions).toBe(5);
		expect(result.effectiveSampleSize).toBeLessThan(1);
		expect(result.status).toBe("insufficient");
	});

	it("keeps old critical negatives blocking until explicit remediation", async () => {
		const db = await fixture();
		await principal(db);
		const old = "2026-01-01T00:00:00.000Z";
		const run = await session(db, PRINCIPAL, { startedAt: old });
		const proof = await execution(db, { occurredAt: old });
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
		const blocked = async () =>
			(await getExternalAgentContextualReputation(db, reputationQuery(run)))
				.blockedByCriticalNegative;
		expect(await blocked()).toBe(true);
		await remediateExternalAgentReviewEvidence(db, {
			organizationId: ORG,
			reviewId: negative.id,
			evidenceRef: "artifact://remediation-1",
			resolvedByType: "user",
			resolvedById: "owner-1",
			resolvedAt: "2026-07-20T00:01:00.000Z",
		});
		expect(await blocked()).toBe(false);
	});

	it("reads legacy proposer harnesses in one tenant-scoped set query", async () => {
		const statements: string[] = [];
		const db = await fixture((sql) => statements.push(sql));
		await principal(db);
		const ids: string[] = [];
		for (let i = 0; i < 51; i++) {
			const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
			ids.push(id);
			await session(db, PRINCIPAL, {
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
				(row) => row.harness === "codex" && row.principalId === PRINCIPAL,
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
});
