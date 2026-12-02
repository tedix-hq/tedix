import { proposeWorkApproval, decideWorkApproval } from "./approvals";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import type { NativeStewardCloseoutFence } from "./crud";
import { organizationMembers } from "../../schema/organization-members";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { installCoreChangeSink } from "../../core-store/work-change";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade, type D1FacadeOptions } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { organizations } from "../../schema/organizations";
import {
	workAttemptOutcomes,
	workAttemptSteps,
	workAttemptMessages,
} from "../../schema/work-items";
import {
	workInteractions,
	workInteractionResponses,
	workCases,
} from "../../schema/work-factory";
import { projects } from "../../schema/projects";
import { policyPacks } from "../../schema/control-plane";
import {
	osApprovalPolicyRevisions,
	osApprovalRules,
} from "../../schema/os-approval-rules";
import { tedis } from "../../schema/tedis";
import {
	heartbeatWorkItemAttempt,
	settleWorkItemAttempt,
	startWorkItemAttempt,
} from "./attempts";
import {
	cancelWorkItem,
	completeWorkItem,
	getWorkItemBySourceIntentId,
	getGoalLoopWorkItemSnapshot,
	listWorkItemsPage,
} from "./crud";
import { getWorkItemEvidence, submitWorkItemEvidence } from "./evidence";
import { WorkFactoryError } from "./factory-state";
import { rethrowWorkAdmissionWriteError } from "./admissions";
import {
	deriveWorkItemReadiness,
	listWorkItemReadinessProjection,
} from "./readiness";

const NOW = "2026-08-20T12:00:00.000Z";
const CONTRACT = JSON.stringify({
	version: 1,
	doneLooksLike: "Done when the named outcome is delivered",
});

const DDL = `
CREATE TABLE work_items (
 review_policy TEXT NOT NULL DEFAULT 'check', handed_in_at TEXT, handed_in_attempt_id TEXT,
 review_due_at TEXT, review_work_item_id TEXT, review_of_work_item_id TEXT, review_round INTEGER NOT NULL DEFAULT 0,
 id TEXT PRIMARY KEY, org_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT,
 disposition TEXT NOT NULL DEFAULT 'proposed', work_kind TEXT NOT NULL DEFAULT 'other', risk_level TEXT NOT NULL DEFAULT 'medium', acceptance_contract TEXT,
 required_capabilities TEXT NOT NULL DEFAULT '[]', required_authorities TEXT NOT NULL DEFAULT '[]', admission_spec_revision TEXT NOT NULL DEFAULT 'test-revision',
 priority TEXT NOT NULL DEFAULT 'medium', priority_level TEXT NOT NULL DEFAULT 'normal', accountable_owner_type TEXT, accountable_owner_id TEXT, steward_type TEXT, steward_id TEXT, reviewer_type TEXT, reviewer_id TEXT, reviewer_lease_expires_at TEXT,
 objective_id TEXT, work_class TEXT, purpose_exception_expires_at TEXT, project_id TEXT, parent_work_item_id TEXT, executor_type TEXT, executor_id TEXT, dispatch_state TEXT, delegation_depth INTEGER, max_attempts INTEGER, root_work_item_id TEXT, root_goal TEXT, budget_share_micros INTEGER, source_session_key TEXT, source_intent_id TEXT, due_date TEXT, deadline TEXT, start_at TEXT, duration_days INTEGER,
 provenance TEXT DEFAULT '{}',
 repository_observer INTEGER GENERATED ALWAYS AS (CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.repositoryObserver') END) VIRTUAL,
 report TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.report') END) VIRTUAL,
 observer_woken_at TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.observerWokenAt') END) VIRTUAL,
 metadata_executor TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.executor') END) VIRTUAL,
 metadata_source TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.source') END) VIRTUAL,
 delegation_root_id TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.childDelegation.rootId') END) VIRTUAL,
 metadata TEXT DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT, accepted_at TEXT, completed_at TEXT, cancelled_at TEXT, landed_at TEXT, version INTEGER NOT NULL DEFAULT 1, UNIQUE (org_id, id)
);
CREATE TABLE work_item_relations (
	id TEXT PRIMARY KEY, org_id TEXT NOT NULL, from_work_item_id TEXT NOT NULL,
	to_work_item_id TEXT NOT NULL, relation_type TEXT NOT NULL, metadata TEXT DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE TABLE work_attempts (
	id TEXT PRIMARY KEY, admission_id TEXT, work_item_id TEXT NOT NULL, org_id TEXT NOT NULL, executor_type TEXT NOT NULL,
	executor_id TEXT NOT NULL, executor_session_id TEXT, external_session_key TEXT, run_id TEXT, runtime_state TEXT NOT NULL,
	outcome TEXT, attempt_number INTEGER NOT NULL, started_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL,
	expires_at TEXT, finished_at TEXT, summary TEXT, version INTEGER NOT NULL DEFAULT 1, metadata TEXT NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX uniq_work_attempt_active ON work_attempts (org_id, work_item_id)
	WHERE runtime_state IN ('queued','running','waiting','retrying');
CREATE TABLE work_admissions (
	id TEXT PRIMARY KEY, org_id TEXT NOT NULL, work_item_id TEXT NOT NULL, work_item_version INTEGER NOT NULL,
	admission_spec_revision TEXT NOT NULL, executor_type TEXT NOT NULL, executor_id TEXT NOT NULL,
	executor_session_id TEXT, external_session_key TEXT, decision TEXT NOT NULL, rejection_code TEXT,
	rejection_reason TEXT, rejection_key TEXT, max_cost_micros INTEGER, decided_at TEXT NOT NULL,
	expires_at TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE work_resource_reservations (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, admission_id TEXT NOT NULL, work_item_id TEXT NOT NULL, pool_id TEXT NOT NULL, pool_version INTEGER NOT NULL, resource_key TEXT NOT NULL, quantity INTEGER NOT NULL, state TEXT NOT NULL, reserved_at TEXT NOT NULL, expires_at TEXT NOT NULL, settled_at TEXT, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE work_budget_reservations (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, admission_id TEXT NOT NULL, work_item_id TEXT NOT NULL, envelope_id TEXT NOT NULL, envelope_version INTEGER NOT NULL, amount_micros INTEGER NOT NULL, consumed_micros INTEGER, state TEXT NOT NULL, reserved_at TEXT NOT NULL, expires_at TEXT NOT NULL, settled_at TEXT, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE work_approval_proposals (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, work_item_id TEXT NOT NULL, work_item_version INTEGER NOT NULL, authority_key TEXT NOT NULL, action TEXT NOT NULL, proposal TEXT NOT NULL DEFAULT '{}', requester_type TEXT NOT NULL, requester_id TEXT NOT NULL, requester_session_id TEXT, requester_external_session_key TEXT, approver_type TEXT NOT NULL, approver_id TEXT NOT NULL, status TEXT NOT NULL, rationale TEXT NOT NULL, expires_at TEXT NOT NULL, resolution_fence TEXT, created_at TEXT NOT NULL, resolved_at TEXT, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE work_approval_decisions (id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL, resolved_proposal_version INTEGER NOT NULL, decision TEXT NOT NULL, decider_type TEXT NOT NULL, decider_id TEXT NOT NULL, rationale TEXT NOT NULL, decided_at TEXT NOT NULL);
CREATE TABLE work_resource_requirements (org_id TEXT NOT NULL, work_item_id TEXT NOT NULL, resource_key TEXT NOT NULL, quantity INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(org_id,work_item_id,resource_key));
CREATE TABLE work_budget_envelopes (id TEXT PRIMARY KEY,org_id TEXT NOT NULL,scope_type TEXT NOT NULL,scope_id TEXT NOT NULL,limit_micros INTEGER NOT NULL,reservation_micros INTEGER NOT NULL,currency TEXT NOT NULL DEFAULT 'USD', mode TEXT NOT NULL DEFAULT 'stop', alerted_percent INTEGER NOT NULL DEFAULT 0,enabled INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT,version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE work_case_items (id TEXT PRIMARY KEY,org_id TEXT NOT NULL,case_id TEXT NOT NULL,work_item_id TEXT NOT NULL,discovered_at TEXT NOT NULL,rationale TEXT);
CREATE TABLE work_evidence (
	id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, org_id TEXT NOT NULL, attempt_id TEXT,
	claim_key TEXT NOT NULL, kind TEXT NOT NULL, uri TEXT NOT NULL, digest TEXT, media_type TEXT, label TEXT,
	submitted_by_type TEXT NOT NULL, submitted_by_id TEXT NOT NULL, submitted_by_session_id TEXT,
	disposition TEXT NOT NULL DEFAULT 'pending', reviewed_by_type TEXT, reviewed_by_id TEXT,
	reviewed_by_session_id TEXT, review_reason TEXT, submitted_at TEXT NOT NULL, reviewed_at TEXT,
	version INTEGER NOT NULL DEFAULT 1, metadata TEXT NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX uniq_work_evidence_observation ON work_evidence(org_id,work_item_id,claim_key,uri,coalesce(digest,''));
CREATE TABLE work_events (
 project_id TEXT, objective_id TEXT,
	sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, org_id TEXT NOT NULL,
	work_item_id TEXT NOT NULL, attempt_id TEXT, event_type TEXT NOT NULL, actor_type TEXT NOT NULL,
	actor_id TEXT NOT NULL, actor_session_id TEXT, payload TEXT NOT NULL DEFAULT '{}', occurred_at TEXT NOT NULL
);
`;

function fixture(options?: D1FacadeOptions) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(DDL);
	sqlite.exec(
		schemaDdl(
			organizations,
			workInteractions,
			workInteractionResponses,
			organizationMembers,
			policyPacks,
			osApprovalPolicyRevisions,
			osApprovalRules,
			tedis,
			workAttemptSteps,
			workAttemptMessages,
		),
	);
	// Without its foreign keys: only some cases seed an organizations row.
	sqlite.exec(schemaDdl({ foreignKeys: false }, workAttemptOutcomes));
	sqlite.exec(
		"CREATE TABLE work_item_comments (id TEXT PRIMARY KEY,work_item_id TEXT NOT NULL,org_id TEXT NOT NULL,author_type TEXT NOT NULL,author_id TEXT,body TEXT NOT NULL,metadata TEXT NOT NULL DEFAULT '{}',created_at TEXT NOT NULL)",
	);
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite, options)) };
}

describe("atomic hygiene cancellation", () => {
	for (const activity of [
		"recent-human",
		"unknown-human",
		"old-human",
		"machine",
		"other-org",
		"attempt",
	]) {
		it(`fences concurrent ${activity} in the mutation statement`, async () => {
			let inserted = false;
			const { sqlite, db } = fixture({
				onPrepare(query, connection) {
					if (inserted || !/^update "work_items"/i.test(query)) return;
					inserted = true;
					if (activity === "attempt") {
						connection.exec(
							`INSERT INTO work_attempts (id,org_id,work_item_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at) VALUES ('past','org','work','tedi','nova','failed','failed',1,'${NOW}','${NOW}')`,
						);
					} else {
						connection
							.prepare(
								"INSERT INTO work_item_comments (id,org_id,work_item_id,author_type,created_at,body) VALUES ('comment',?,'work',?,?,'Concurrent activity')",
							)
							.run(
								activity === "other-org" ? "other" : "org",
								activity === "machine" ? "tedi" : "user",
								activity === "old-human"
									? "2026-08-17T00:00:00Z"
									: activity === "unknown-human"
										? "unknown"
										: NOW,
							);
					}
				},
			});
			seed(sqlite, "work");
			const operation = cancelWorkItem(db, {
				orgId: "org",
				workItemId: "work",
				actor: { type: "tedi", id: "nova" },
				expectedWorkItemVersion: 1,
				cancelledAt: NOW,
				hygiene: { humanQuietHours: 48, noAttempts: true },
			});
			const protectedItem = [
				"recent-human",
				"unknown-human",
				"attempt",
			].includes(activity);
			if (protectedItem) {
				await expect(operation).rejects.toMatchObject({ code: "NOT_READY" });
				expect(
					sqlite.prepare("SELECT count(*) AS n FROM work_events").get(),
				).toEqual({ n: 0 });
			} else
				await expect(operation).resolves.toMatchObject({
					disposition: "cancelled",
				});
			expect(inserted).toBe(true);
			sqlite.close();
		});
	}
});

function seed(sqlite: DatabaseSync, id: string, disposition = "accepted") {
	sqlite
		.prepare(
			`INSERT INTO work_items
			 (id,org_id,title,disposition,acceptance_contract,accountable_owner_type,accountable_owner_id,created_at,accepted_at,work_class,objective_id)
			 VALUES (?, 'org', ?, ?, ?, 'system', 'test', ?, ?, 'objective', 'objective')`,
		)
		.run(
			id,
			id,
			disposition,
			CONTRACT,
			NOW,
			disposition === "accepted" ? NOW : null,
		);
	if (disposition === "accepted")
		for (const executor of [
			{
				key: "worker",
				type: "tedi",
				id: "worker",
				expiry: "2026-08-20T13:00:00.000Z",
			},
			{
				key: "one",
				type: "tedi",
				id: "one",
				expiry: "2026-08-20T11:00:00.000Z",
			},
			{
				key: "two",
				type: "tedi",
				id: "two",
				expiry: "2026-08-20T13:00:00.000Z",
			},
			{
				key: "agent",
				type: "external_agent",
				id: "agent",
				session: "session",
				expiry: "2026-08-20T13:00:00.000Z",
			},
			{
				key: "agent-final",
				type: "external_agent",
				id: "agent",
				session: "session-id",
				expiry: "2026-08-20T13:00:00.000Z",
			},
		])
			sqlite
				.prepare(
					`INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) VALUES (?, 'org', ?, 1, 'test-revision', ?, ?, ?, ?, 'admitted', ?, ?, ?)`,
				)
				.run(
					`admission-${id}-${executor.key}`,
					id,
					executor.type,
					executor.id,
					executor.session ?? null,
					executor.type === "external_agent" ? "external-key" : null,
					NOW,
					executor.expiry,
					NOW,
				);
}

describe("artifact-neutral work factory", () => {
	it("holds canonical human requests across executors and fresh clients, then permits pickup after resolution", async () => {
		const { sqlite, db } = fixture();
		sqlite.exec(schemaDdl(projects, workCases));
		sqlite.exec(
			"INSERT INTO organizations(id,name,slug) VALUES ('org','Fixture','fixture')",
		);
		seed(sqlite, "human-wait");
		sqlite.exec(`UPDATE work_items SET executor_type='external_agent', executor_id='codex', dispatch_state='ready' WHERE id='human-wait';
   INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
   VALUES ('ask','org','human-wait','question','Choose','Choose the input','tedi','worker','user','owner','${NOW}');`);
		const next = (executor: string) => ({
			orgId: "org",
			workItemId: "human-wait",
			admissionId: `admission-human-wait-${executor}`,
			executor: { type: "tedi" as const, id: executor },
			startedAt: NOW,
			expiresAt: "2026-08-20T13:00:00.000Z",
		});
		for (const executor of ["worker", "two"]) {
			const restarted = createDbQueryClient(createD1Facade(sqlite));
			expect(
				await deriveWorkItemReadiness(restarted, {
					orgId: "org",
					workItemId: "human-wait",
					derivedAt: NOW,
				}),
			).toMatchObject({
				ready: false,
				reasons: [
					{ detail: "Waiting on a person's answer to an open request" },
				],
			});
			expect(
				(
					await listWorkItemsPage(restarted, {
						orgId: "org",
						dispatchReadyOnly: true,
						now: NOW,
					})
				).data,
			).toHaveLength(0);
			await expect(
				startWorkItemAttempt(restarted, next(executor)),
			).rejects.toThrow();
		}
		sqlite.exec(
			`UPDATE work_interactions SET status='resolved', version=3, resolved_at='${NOW}' WHERE id='ask'`,
		);
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "human-wait",
					derivedAt: NOW,
				})
			).ready,
		).toBe(true);
		expect(
			(
				await listWorkItemsPage(db, {
					orgId: "org",
					dispatchReadyOnly: true,
					now: NOW,
				})
			).data,
		).toHaveLength(1);
		const started = await startWorkItemAttempt(db, next("two"));
		const settled = await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "human-wait",
			attemptId: started.attempt.id,
			executor: next("two").executor,
			outcome: "waiting_on_user",
			settledAt: NOW,
		});
		expect(settled.attempt).toMatchObject({
			runtimeState: "finished",
			outcome: "waiting_on_user",
			finishedAt: NOW,
		});
		expect(settled.workItem.disposition).toBe("accepted");
	});

	it("admits a fresh check session past a deadline reminder while honoring a real request", async () => {
		const { sqlite, db } = fixture();
		onTestFinished(() => sqlite.close());
		sqlite.exec(schemaDdl(projects, workCases));
		sqlite.exec(
			"INSERT INTO organizations(id,name,slug) VALUES ('org','Fixture','fixture')",
		);
		seed(sqlite, "original");
		seed(sqlite, "check");
		sqlite.exec(`UPDATE work_items SET review_of_work_item_id='original',
			metadata='{"reviewStep":"check","reviewExcludedSessionId":"session"}' WHERE id='check';`);
		await db.insert(workInteractions).values({
			id: "request",
			orgId: "org",
			workItemId: "check",
			kind: "question",
			subject: "Check the outcome",
			prompt: "Verify the result",
			creatorType: "system",
			creatorId: "tedix",
			targetType: "user",
			targetId: "owner",
			createdAt: NOW,
		});
		const readiness = () =>
			deriveWorkItemReadiness(db, {
				orgId: "org",
				workItemId: "check",
				derivedAt: NOW,
			});
		expect(await readiness()).toMatchObject({
			ready: false,
			reasons: [{ detail: "Waiting on a person's answer to an open request" }],
		});
		sqlite.exec(
			`UPDATE work_interactions SET metadata='{"source":"deadline-decisions"}' WHERE id='request';`,
		);
		expect(await readiness()).toMatchObject({ ready: true });
		const start = (sessionId: string, admissionId: string) =>
			startWorkItemAttempt(db, {
				orgId: "org",
				workItemId: "check",
				admissionId,
				executor: { type: "external_agent", id: "agent" },
				sessionId,
				externalSessionKey: "external-key",
				startedAt: NOW,
				expiresAt: "2026-08-20T13:00:00.000Z",
			});
		await expect(start("session", "admission-check-agent")).rejects.toThrow(
			"The session that handed in the result cannot check it",
		);
		await expect(
			start("session-id", "admission-check-agent-final"),
		).resolves.toMatchObject({
			attempt: { runtimeState: "running", executorSessionId: "session-id" },
		});
	});

	it("reports a guard-trigger abort for Work waiting on review as a refusal, not a fault", () => {
		const abort = Object.assign(
			new Error("Work is waiting on independent review"),
			{ name: "PostgresError", code: "23514" },
		);
		expect(() => rethrowWorkAdmissionWriteError(abort)).toThrow(
			expect.objectContaining({
				name: "WorkAdmissionError",
				rejectionCode: "evaluation_required",
			}),
		);
	});

	it("fences a queued lane start after the same Work version settles", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		const first = await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			admissionId: "admission-work-worker",
			executor: { type: "tedi", id: "worker" },
			startedAt: NOW,
			expiresAt: "2026-08-20T13:00:00.000Z",
		});
		await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			attemptId: first.attempt.id,
			executor: { type: "tedi", id: "worker" },
			outcome: "succeeded",
			settledAt: NOW,
		});
		const next = {
			orgId: "org",
			workItemId: "work",
			admissionId: "admission-work-two",
			executor: { type: "tedi" as const, id: "two" },
			startedAt: NOW,
			expiresAt: "2026-08-20T13:00:00.000Z",
			metadata: { lane: true },
		};
		await expect(startWorkItemAttempt(db, next)).rejects.toThrow(
			"already has a settled result",
		);
		await expect(
			startWorkItemAttempt(db, { ...next, metadata: {} }),
		).rejects.toThrow("already has a settled result");
	});

	it("persists a one-line failure reason in the attempt and settlement event", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "failure-detail");
		const started = await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "failure-detail",
			admissionId: "admission-failure-detail-worker",
			executor: { type: "tedi", id: "worker" },
			startedAt: NOW,
			expiresAt: "2026-08-20T13:00:00.000Z",
		});
		const settled = await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "failure-detail",
			attemptId: started.attempt.id,
			executor: { type: "tedi", id: "worker" },
			outcome: "failed",
			summary:
				"Prepared the editorial packet.\nRemaining blocker: owner authorization is missing.",
			settledAt: "2026-08-20T12:01:00.000Z",
		});
		expect(settled.attempt.summary?.split("\n")[0]).toBe(
			"Failed: Remaining blocker: owner authorization is missing.",
		);
		expect(settled.attempt.metadata.failureReason).toBe(
			"Remaining blocker: owner authorization is missing.",
		);
		const event = sqlite
			.prepare(
				"SELECT payload FROM work_events WHERE attempt_id=? AND event_type='attempt.settled'",
			)
			.get(started.attempt.id);
		expect(JSON.parse(event!.payload as string).summary).toBe(
			settled.attempt.summary,
		);
	});
	it("admits only one concurrent factory retry and cannot exceed the last retry slot", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "factory");
		sqlite
			.prepare(
				"UPDATE work_items SET metadata=?,max_attempts=2 WHERE id='factory'",
			)
			.run(JSON.stringify({ factoryCycle: {} }));
		const start = (key: string, at: string) =>
			startWorkItemAttempt(db, {
				orgId: "org",
				workItemId: "factory",
				admissionId: `admission-factory-${key}`,
				executor: { type: "tedi", id: key },
				startedAt: at,
				expiresAt: "2026-08-20T13:00:00.000Z",
			});
		const first = await start("worker", NOW);
		await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "factory",
			attemptId: first.attempt.id,
			executor: { type: "tedi", id: "worker" },
			outcome: "failed",
			settledAt: "2026-08-20T12:01:00.000Z",
		});
		const contenders = await Promise.allSettled([
			start("one", "2026-08-20T12:02:00.000Z"),
			start("two", "2026-08-20T12:02:00.000Z"),
		]);
		const winners = contenders.filter(
			(result) => result.status === "fulfilled",
		);
		expect(winners).toHaveLength(1);
		const losers = contenders.filter((result) => result.status === "rejected");
		expect(losers).toHaveLength(1);
		expect(losers[0]!.reason).toBeInstanceOf(WorkFactoryError);
		const winner = winners[0]!.value.attempt;
		expect(winner.attemptNumber).toBe(2);
		await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "factory",
			attemptId: winner.id,
			executor: { type: "tedi", id: winner.executorId },
			outcome: "failed",
			settledAt: "2026-08-20T12:03:00.000Z",
		});
		await expect(
			start("worker", "2026-08-20T12:04:00.000Z"),
		).rejects.toMatchObject({ code: "NOT_READY" });
		expect(
			sqlite
				.prepare(
					"SELECT attempt_number FROM work_attempts WHERE work_item_id='factory' ORDER BY attempt_number",
				)
				.all(),
		).toEqual([{ attempt_number: 1 }, { attempt_number: 2 }]);
	});

	it("atomically rejects a stale admission after the factory retry cap is consumed", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "factory");
		sqlite
			.prepare(
				"UPDATE work_items SET metadata=?,max_attempts=1 WHERE id='factory'",
			)
			.run(JSON.stringify({ factoryCycle: {} }));
		const first = await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "factory",
			admissionId: "admission-factory-worker",
			executor: { type: "tedi", id: "worker" },
			startedAt: NOW,
			expiresAt: "2026-08-20T13:00:00.000Z",
		});
		await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "factory",
			attemptId: first.attempt.id,
			executor: { type: "tedi", id: "worker" },
			outcome: "failed",
			settledAt: "2026-08-20T12:01:00.000Z",
		});
		await expect(
			startWorkItemAttempt(db, {
				orgId: "org",
				workItemId: "factory",
				admissionId: "admission-factory-two",
				executor: { type: "tedi", id: "two" },
				startedAt: "2026-08-20T12:02:00.000Z",
				expiresAt: "2026-08-20T13:00:00.000Z",
			}),
		).rejects.toMatchObject({ code: "NOT_READY" });
		expect(
			sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM work_attempts WHERE work_item_id='factory'",
				)
				.get(),
		).toMatchObject({ count: 1 });
	});

	it("fails closed on malformed factory retry limits", async () => {
		for (const maxAttempts of [0, 6, null]) {
			const { sqlite, db } = fixture();
			seed(sqlite, "factory");
			sqlite
				.prepare(
					"UPDATE work_items SET metadata=?,max_attempts=? WHERE id='factory'",
				)
				.run(JSON.stringify({ factoryCycle: {} }), maxAttempts);
			await expect(
				startWorkItemAttempt(db, {
					orgId: "org",
					workItemId: "factory",
					admissionId: "admission-factory-worker",
					executor: { type: "tedi", id: "worker" },
					startedAt: NOW,
					expiresAt: "2026-08-20T13:00:00.000Z",
				}),
			).rejects.toMatchObject({ code: "NOT_READY" });
		}
	});
	it("resolves a Work Item by its org-scoped source intent", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite
			.prepare("UPDATE work_items SET source_intent_id=? WHERE id='work'")
			.run("child-run-1");

		await expect(
			getWorkItemBySourceIntentId(db, {
				orgId: "org",
				sourceIntentId: "child-run-1",
			}),
		).resolves.toMatchObject({ id: "work", orgId: "org" });
		await expect(
			getWorkItemBySourceIntentId(db, {
				orgId: "other-org",
				sourceIntentId: "child-run-1",
			}),
		).resolves.toBeNull();
	});

	it("counts objective completion independently from its bounded preview", async () => {
		const { sqlite, db } = fixture();
		for (const id of ["a", "b", "c"]) seed(sqlite, id);
		sqlite
			.prepare(
				"UPDATE work_items SET objective_id='objective', disposition=CASE WHEN id='a' THEN 'completed' ELSE disposition END",
			)
			.run();
		expect(
			await getGoalLoopWorkItemSnapshot(db, {
				orgId: "org",
				objectiveId: "objective",
				outstandingPreviewLimit: 1,
			}),
		).toEqual({
			total: 3,
			doneCount: 1,
			outstandingCount: 2,
			outstandingIds: ["b"],
		});
	});

	it("derives readiness from the canonical dependency direction", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "blocker");
		seed(sqlite, "dependent");
		sqlite
			.prepare(
				"INSERT INTO work_item_relations VALUES ('rel','org','blocker','dependent','blocks','{}',?)",
			)
			.run(NOW);
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "dependent",
					budgetAdmissible: true,
					resourcesAvailable: true,
					derivedAt: NOW,
				})
			).state,
		).toBe("dependencies_blocked");
		sqlite
			.prepare(
				"UPDATE work_items SET disposition='completed' WHERE id='blocker'",
			)
			.run();
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "dependent",
					budgetAdmissible: true,
					resourcesAvailable: true,
					derivedAt: NOW,
				})
			).state,
		).toBe("ready");
	});

	it("accepts the same uri as a distinct observation when a digest differs", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		const { attempt } = await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			admissionId: "admission-work-worker",
			executor: { type: "tedi", id: "worker" },
			expiresAt: "2026-08-20T13:00:00.000Z",
			startedAt: NOW,
		});
		const submit = (digest?: string) =>
			submitWorkItemEvidence(db, {
				orgId: "org",
				workItemId: "work",
				attemptId: attempt.id,
				claimKey: "outcome",
				kind: "artifact",
				uri: "artifact://superseded",
				digest,
				submittedBy: { type: "tedi", id: "worker" },
				submittedAt: NOW,
			});
		const first = await submit();
		const second = await submit("sha256:corrected");
		expect(second.id).not.toBe(first.id);
	});

	it("fences evidence to the active attempt and closes it at completion", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite.exec("UPDATE work_items SET review_policy='none' WHERE id='work'");
		const { attempt } = await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			admissionId: "admission-work-worker",
			executor: { type: "tedi", id: "worker" },
			expiresAt: "2026-08-20T13:00:00.000Z",
			startedAt: NOW,
		});
		const changes = vi.fn();
		installCoreChangeSink(changes);
		onTestFinished(() => installCoreChangeSink());
		const evidence = await submitWorkItemEvidence(db, {
			orgId: "org",
			workItemId: "work",
			attemptId: attempt.id,
			claimKey: "outcome",
			kind: "artifact",
			uri: "artifact://result",
			submittedBy: { type: "tedi", id: "worker" },
			submittedAt: NOW,
		});
		expect(evidence.disposition).toBe("pending");
		expect(changes).toHaveBeenCalledExactlyOnceWith([
			{ orgId: "org", workItemId: "work" },
		]);
		await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			attemptId: attempt.id,
			executor: { type: "tedi", id: "worker" },
			outcome: "succeeded",
			settledAt: NOW,
		});
		expect(
			(
				await completeWorkItem(db, {
					orgId: "org",
					workItemId: "work",
					actor: { type: "system", id: "review" },
					completedAt: NOW,
				})
			).disposition,
		).toBe("completed");

		await expect(
			submitWorkItemEvidence(db, {
				orgId: "org",
				workItemId: "work",
				attemptId: attempt.id,
				claimKey: "outcome",
				kind: "artifact",
				uri: "artifact://stale",
				submittedBy: { type: "tedi", id: "worker" },
				submittedAt: NOW,
			}),
		).rejects.toBeInstanceOf(WorkFactoryError);
	});

	// Settled means done: completion counts no evidence and requires no review
	// (decisions/minimal-gates-over-pre-proof.md). A legacy item whose
	// stored contract still declares claims and a contract-less item both
	// complete through the same path, with or without any evidence rows.
	it("completes accepted work with no evidence, contract or not", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "legacy");
		seed(sqlite, "plain");
		sqlite
			.prepare(
				"UPDATE work_items SET acceptance_contract=NULL WHERE id='plain'",
			)
			.run();
		for (const workItemId of ["legacy", "plain"])
			expect(
				(
					await completeWorkItem(db, {
						orgId: "org",
						workItemId,
						actor: { type: "system", id: "review" },
						completedAt: NOW,
					})
				).disposition,
			).toBe("completed");
	});

	it("completes and records a closing comment atomically, including rollback and stale-version fences", async () => {
		const { sqlite, db } = fixture();
		for (const id of ["work", "rollback", "stale"]) seed(sqlite, id);
		const params = {
			orgId: "org",
			workItemId: "work",
			actor: { type: "tedi" as const, id: "worker" },
			completedAt: NOW,
			closingComment: { id: "closing", body: "Completed with a verified SHA" },
		};
		await completeWorkItem(db, params);
		expect(
			sqlite
				.prepare(
					"SELECT body,author_type,author_id FROM work_item_comments WHERE id='closing'",
				)
				.get(),
		).toEqual({
			body: params.closingComment.body,
			author_type: "tedi",
			author_id: "worker",
		});
		await expect(
			completeWorkItem(db, { ...params, workItemId: "rollback" }),
		).rejects.toThrow();
		expect(
			sqlite
				.prepare("SELECT disposition FROM work_items WHERE id='rollback'")
				.get(),
		).toEqual({ disposition: "accepted" });
		expect(
			sqlite
				.prepare(
					"SELECT count(*) AS count FROM work_events WHERE work_item_id='rollback' AND event_type='work.completed'",
				)
				.get(),
		).toEqual({ count: 0 });
		await expect(
			completeWorkItem(db, {
				...params,
				workItemId: "stale",
				expectedWorkItemVersion: 99,
				closingComment: { id: "stale-comment", body: "Never inserted" },
			}),
		).rejects.toThrow();
		expect(
			sqlite
				.prepare(
					"SELECT count(*) AS count FROM work_item_comments WHERE id='stale-comment'",
				)
				.get(),
		).toEqual({ count: 0 });
	});

	// A peer re-issuing complete must drain the item, not deadlock it.
	it("returns the settled row when completion is re-issued", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		const first = await completeWorkItem(db, {
			orgId: "org",
			workItemId: "work",
			actor: { type: "system", id: "review" },
			completedAt: NOW,
		});
		const again = await completeWorkItem(db, {
			orgId: "org",
			workItemId: "work",
			actor: { type: "system", id: "review" },
			completedAt: "2026-08-20T12:05:00.000Z",
		});
		expect(again.disposition).toBe("completed");
		// Idempotent, not a second write: version and completion timestamp hold.
		expect(again.version).toBe(first.version);
		expect(again.completedAt).toBe(first.completedAt);
		expect(
			sqlite
				.prepare(
					"SELECT count(*) AS total FROM work_events WHERE work_item_id='work' AND event_type='work.completed'",
				)
				.get(),
		).toEqual({ total: 1 });
	});

	it("atomically expires a timed-out attempt before acquiring its active slot", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		const first = await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			admissionId: "admission-work-one",
			executor: { type: "tedi", id: "one" },
			expiresAt: "2026-08-20T11:00:00.000Z",
			startedAt: "2026-08-20T10:00:00.000Z",
		});
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "work",
					budgetAdmissible: true,
					resourcesAvailable: true,
					derivedAt: NOW,
				})
			).state,
		).toBe("ready");
		const second = await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			admissionId: "admission-work-two",
			executor: { type: "tedi", id: "two" },
			expiresAt: "2026-08-20T13:00:00.000Z",
			startedAt: NOW,
		});
		expect(second.attempt.attemptNumber).toBe(2);
		expect(
			sqlite
				.prepare("SELECT runtime_state FROM work_attempts WHERE id=?")
				.get(first.attempt.id),
		).toEqual({ runtime_state: "expired" });
	});

	it("settles when a same-Attempt heartbeat lands between the settle's read and write", async () => {
		const { sqlite } = fixture();
		seed(sqlite, "work");
		const facade = createD1Facade(sqlite);
		const db = createDbQueryClient(facade);
		const { attempt } = await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			admissionId: "admission-work-worker",
			executor: { type: "tedi", id: "worker" },
			expiresAt: "2026-08-20T13:00:00.000Z",
			startedAt: NOW,
		});
		// Observed on a live Work Item: the executor's own heartbeat bumped the
		// version after the settle read it, so a valid settle was refused.
		const bump = (times: number) => {
			const original = facade.batch.bind(facade);
			let left = times;
			facade.batch = (async (statements: Parameters<typeof original>[0]) => {
				if (left-- > 0)
					sqlite
						.prepare("UPDATE work_attempts SET version=version+1 WHERE id=?")
						.run(attempt.id);
				return original(statements);
			}) as typeof facade.batch;
		};
		bump(1);
		const settled = await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			attemptId: attempt.id,
			executor: { type: "tedi", id: "worker" },
			outcome: "succeeded",
			settledAt: NOW,
		});
		expect(settled.attempt).toMatchObject({
			id: attempt.id,
			outcome: "succeeded",
			runtimeState: "finished",
		});

		// A version that keeps moving is bounded: the settle gives up as stale.
		seed(sqlite, "work-2");
		const second = await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work-2",
			admissionId: "admission-work-2-worker",
			executor: { type: "tedi", id: "worker" },
			expiresAt: "2026-08-20T13:00:00.000Z",
			startedAt: NOW,
		});
		const original = facade.batch.bind(facade);
		facade.batch = (async (statements: Parameters<typeof original>[0]) => {
			sqlite
				.prepare("UPDATE work_attempts SET version=version+1 WHERE id=?")
				.run(second.attempt.id);
			return original(statements);
		}) as typeof facade.batch;
		await expect(
			settleWorkItemAttempt(db, {
				orgId: "org",
				workItemId: "work-2",
				attemptId: second.attempt.id,
				executor: { type: "tedi", id: "worker" },
				outcome: "succeeded",
				settledAt: NOW,
			}),
		).rejects.toMatchObject({ code: "STALE_ATTEMPT" });
	});

	it("rejects settlement after authority expiry", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite
			.prepare(
				"UPDATE work_admissions SET expires_at='2026-08-20T11:00:00.000Z' WHERE id='admission-work-worker'",
			)
			.run();
		const { attempt } = await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			admissionId: "admission-work-worker",
			executor: { type: "tedi", id: "worker" },
			expiresAt: "2026-08-20T11:00:00.000Z",
			startedAt: "2026-08-20T10:00:00.000Z",
		});
		await expect(
			settleWorkItemAttempt(db, {
				orgId: "org",
				workItemId: "work",
				attemptId: attempt.id,
				executor: { type: "tedi", id: "worker" },
				outcome: "succeeded",
				settledAt: NOW,
			}),
		).rejects.toMatchObject({ code: "STALE_ATTEMPT" });
	});

	it("renews heartbeat expiry from a bounded server TTL", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		const { attempt } = await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			admissionId: "admission-work-worker",
			executor: { type: "tedi", id: "worker" },
			expiresAt: "2026-08-20T13:00:00.000Z",
			startedAt: NOW,
		});
		const renewed = await heartbeatWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			attemptId: attempt.id,
			executor: { type: "tedi", id: "worker" },
			heartbeatAt: NOW,
			leaseTtlMs: 60_000,
		});
		expect(renewed.expiresAt).toBe("2026-08-20T12:01:00.000Z");
		await expect(
			heartbeatWorkItemAttempt(db, {
				orgId: "org",
				workItemId: "work",
				attemptId: attempt.id,
				executor: { type: "tedi", id: "worker" },
				heartbeatAt: NOW,
				leaseTtlMs: 100,
			}),
		).rejects.toMatchObject({ code: "NOT_READY" });
	});

	it("rejects an out-of-order heartbeat without shortening active authority", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		const { attempt } = await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			admissionId: "admission-work-worker",
			executor: { type: "tedi", id: "worker" },
			expiresAt: "2026-08-20T13:00:00.000Z",
			startedAt: "2026-08-20T11:55:00.000Z",
		});
		const renewed = await heartbeatWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			attemptId: attempt.id,
			executor: { type: "tedi", id: "worker" },
			heartbeatAt: NOW,
			leaseTtlMs: 60_000,
		});
		await expect(
			heartbeatWorkItemAttempt(db, {
				orgId: "org",
				workItemId: "work",
				attemptId: attempt.id,
				executor: { type: "tedi", id: "worker" },
				heartbeatAt: "2026-08-20T11:59:00.000Z",
				leaseTtlMs: 60_000,
			}),
		).rejects.toMatchObject({ code: "STALE_ATTEMPT" });
		expect(
			sqlite
				.prepare(
					"SELECT heartbeat_at, expires_at, version FROM work_attempts WHERE id=?",
				)
				.get(attempt.id),
		).toEqual({
			heartbeat_at: renewed.heartbeatAt,
			expires_at: renewed.expiresAt,
			version: renewed.version,
		});
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "work",
					derivedAt: "2026-08-20T12:00:30.000Z",
				})
			).state,
		).toBe("already_running");
	});

	it("requires and immutably fences external session keys", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		await expect(
			startWorkItemAttempt(db, {
				orgId: "org",
				workItemId: "work",
				admissionId: "admission-work-agent-final",
				executor: { type: "external_agent", id: "agent" },
				sessionId: "session",
				expiresAt: "2026-08-20T13:00:00.000Z",
				startedAt: NOW,
			}),
		).rejects.toMatchObject({ code: "NOT_READY" });
		const { attempt } = await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			admissionId: "admission-work-agent",
			executor: { type: "external_agent", id: "agent" },
			sessionId: "session",
			externalSessionKey: "external-key",
			expiresAt: "2026-08-20T13:00:00.000Z",
			startedAt: NOW,
		});
		expect(attempt.externalSessionKey).toBe("external-key");
		await expect(
			heartbeatWorkItemAttempt(db, {
				orgId: "org",
				workItemId: "work",
				attemptId: attempt.id,
				executor: { type: "external_agent", id: "agent" },
				sessionId: "session",
				externalSessionKey: "wrong",
				heartbeatAt: NOW,
				leaseTtlMs: 60_000,
			}),
		).rejects.toMatchObject({ code: "STALE_ATTEMPT" });
	});

	it("rolls back attempt acquisition when its event insert fails", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite.exec(
			"CREATE TRIGGER reject_work_event BEFORE INSERT ON work_events BEGIN SELECT RAISE(ABORT, 'event rejected'); END;",
		);
		await expect(
			startWorkItemAttempt(db, {
				orgId: "org",
				workItemId: "work",
				admissionId: "admission-work-worker",
				executor: { type: "tedi", id: "worker" },
				expiresAt: "2026-08-20T13:00:00.000Z",
				startedAt: NOW,
			}),
		).rejects.toThrow("event rejected");
		expect(
			sqlite.prepare("SELECT count(*) AS n FROM work_attempts").get(),
		).toEqual({ n: 0 });
	});

	it("rolls back evidence submission when its event insert fails", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite.exec(
			"CREATE TRIGGER reject_work_event BEFORE INSERT ON work_events BEGIN SELECT RAISE(ABORT, 'event rejected'); END;",
		);
		const changes = vi.fn();
		installCoreChangeSink(changes);
		onTestFinished(() => installCoreChangeSink());
		await expect(
			submitWorkItemEvidence(db, {
				orgId: "org",
				workItemId: "work",
				claimKey: "outcome",
				kind: "artifact",
				uri: "artifact://atomic",
				submittedBy: { type: "system", id: "system" },
				submittedAt: NOW,
			}),
		).rejects.toThrow("event rejected");
		expect(changes).not.toHaveBeenCalled();
		expect(
			sqlite.prepare("SELECT count(*) AS n FROM work_evidence").get(),
		).toEqual({ n: 0 });
	});

	it("reads one evidence row only through its exact organization and Work identity", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		const evidence = await submitWorkItemEvidence(db, {
			orgId: "org",
			workItemId: "work",
			claimKey: "outcome",
			kind: "artifact",
			uri: "artifact://exact",
			submittedBy: { type: "system", id: "system" },
			submittedAt: NOW,
		});
		expect(
			await getWorkItemEvidence(db, {
				orgId: "org",
				workItemId: "work",
				evidenceId: evidence.id,
			}),
		).toMatchObject({ id: evidence.id });
		expect(
			await getWorkItemEvidence(db, {
				orgId: "other",
				workItemId: "work",
				evidenceId: evidence.id,
			}),
		).toBeNull();
		expect(
			await getWorkItemEvidence(db, {
				orgId: "org",
				workItemId: "other",
				evidenceId: evidence.id,
			}),
		).toBeNull();
	});

	it("fences completion and cancellation to the version authorized by the caller", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite.exec("UPDATE work_items SET version=2 WHERE id='work'");
		await expect(
			completeWorkItem(db, {
				orgId: "org",
				workItemId: "work",
				actor: { type: "tedi", id: "nova" },
				expectedWorkItemVersion: 1,
				completedAt: NOW,
			}),
		).rejects.toMatchObject({ code: "NOT_READY" });
		await expect(
			cancelWorkItem(db, {
				orgId: "org",
				workItemId: "work",
				actor: { type: "tedi", id: "nova" },
				expectedWorkItemVersion: 1,
				reason: "Superseded",
				cancelledAt: NOW,
			}),
		).rejects.toMatchObject({ code: "NOT_READY" });
		expect(
			sqlite
				.prepare("SELECT disposition FROM work_items WHERE id='work'")
				.get(),
		).toEqual({ disposition: "accepted" });
		expect(
			sqlite.prepare("SELECT count(*) AS n FROM work_events").get(),
		).toEqual({ n: 0 });
	});

	it("rejects terminal disposition while an authoritative attempt is active", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			admissionId: "admission-work-worker",
			executor: { type: "tedi", id: "worker" },
			expiresAt: "2026-08-20T13:00:00.000Z",
			startedAt: NOW,
		});
		await expect(
			cancelWorkItem(db, {
				orgId: "org",
				workItemId: "work",
				actor: { type: "system", id: "operator" },
				cancelledAt: NOW,
			}),
		).rejects.toMatchObject({ code: "NOT_READY" });
		expect(
			sqlite
				.prepare("SELECT disposition FROM work_items WHERE id='work'")
				.get(),
		).toEqual({ disposition: "accepted" });
	});

	it("fails readiness closed for unevaluated budget and resources", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite.exec(
			`INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','work','browser',1,'${NOW}','${NOW}'); INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('budget','org','work_item','work',100,10,'USD','${NOW}')`,
		);
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "work",
					derivedAt: NOW,
				})
			).state,
		).toBe("evaluation_required");
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "work",
					budgetAdmissible: false,
					resourcesAvailable: false,
					derivedAt: NOW,
				})
			).state,
		).toBe("resource_blocked");
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "work",
					budgetAdmissible: true,
					resourcesAvailable: false,
					derivedAt: NOW,
				})
			).state,
		).toBe("resource_blocked");
	});

	it("loads exact approval receipts while preserving unevaluated executor capability", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite
			.prepare(
				"UPDATE work_items SET required_capabilities='[\"browser\"]' WHERE id='work'",
			)
			.run();
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "work",
					derivedAt: NOW,
				})
			).state,
		).toBe("evaluation_required");
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "work",
					availableCapabilities: [],
					derivedAt: NOW,
				})
			).state,
		).toBe("capability_blocked");
		sqlite
			.prepare(
				"UPDATE work_items SET required_capabilities='[]',required_authorities='[\"deploy\"]' WHERE id='work'",
			)
			.run();
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "work",
					derivedAt: NOW,
				})
			).state,
		).toBe("approval_blocked");
		sqlite
			.prepare(
				"UPDATE work_items SET required_authorities='[]',risk_level='high' WHERE id='work'",
			)
			.run();
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "work",
					derivedAt: NOW,
				})
			).state,
		).toBe("approval_blocked");
	});

	it("accepts only current unexpired exact approval receipts in readiness", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite.exec(`
			UPDATE work_items SET required_authorities='["deploy"]', risk_level='high' WHERE id='work';
			INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,requester_type,requester_id,approver_type,approver_id,status,rationale,expires_at,created_at,version)
			VALUES ('stale','org','work',0,'deploy','admission','system','tedix','user','user','approved','stale','2026-08-20T13:00:00.000Z','2026-08-20T10:00:00.000Z',2),
			       ('expired','org','work',1,'risk:high','admission','system','tedix','user','user','approved','expired','2026-08-20T11:00:00.000Z','2026-08-20T10:00:00.000Z',2);
			INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at)
			VALUES ('stale-decision','stale',2,'approved','user','user','stale','2026-08-20T10:30:00.000Z'),
			       ('expired-decision','expired',2,'approved','user','user','expired','2026-08-20T10:30:00.000Z');
		`);
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "work",
					derivedAt: NOW,
				})
			).state,
		).toBe("approval_blocked");
		sqlite.exec(`
			INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,requester_type,requester_id,approver_type,approver_id,status,rationale,expires_at,created_at,version)
			VALUES ('deploy','org','work',1,'deploy','admission','system','tedix','user','user','approved','deploy','2026-08-20T13:00:00.000Z','2026-08-20T10:00:00.000Z',2),
			       ('risk','org','work',1,'risk:high','admission','system','tedix','user','user','approved','risk','2026-08-20T13:00:00.000Z','2026-08-20T10:00:00.000Z',2);
			INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at)
			VALUES ('deploy-decision','deploy',2,'approved','user','user','deploy','2026-08-20T10:30:00.000Z'),
			       ('risk-decision','risk',2,'approved','user','user','risk','2026-08-20T10:30:00.000Z');
		`);
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "work",
					derivedAt: NOW,
				})
			).state,
		).toBe("ready");
	});

	it("keyset-pages accepted readiness with a stable timestamp/id tie-break", async () => {
		const { sqlite, db } = fixture();
		for (let index = 0; index < 55; index++)
			seed(sqlite, `item-${index.toString().padStart(3, "0")}`);
		seed(sqlite, "proposed", "proposed");
		sqlite
			.prepare(
				`INSERT INTO work_items
				 (id,org_id,title,disposition,acceptance_contract,created_at,accepted_at)
				 VALUES ('other-org','other','Other','accepted',?, ?, ?)`,
			)
			.run(CONTRACT, NOW, NOW);

		const defaultPage = await listWorkItemReadinessProjection(db, {
			orgId: "org",
			observedAt: NOW,
		});
		expect(defaultPage.data).toHaveLength(25);
		expect(defaultPage.nextCursor).toEqual({
			createdAt: NOW,
			id: "item-030",
		});

		const first = await listWorkItemReadinessProjection(db, {
			orgId: "org",
			limit: 999,
			observedAt: NOW,
		});
		expect(first.data).toHaveLength(50);
		expect(first.hasMore).toBe(true);
		expect(first.data[0]?.workItem.id).toBe("item-054");
		expect(first.nextCursor).toEqual({ createdAt: NOW, id: "item-005" });

		expect(first.data[0]?.readiness.state).toBe("ready");

		const second = await listWorkItemReadinessProjection(db, {
			orgId: "org",
			cursor: first.nextCursor!,
			limit: 50,
			observedAt: NOW,
		});
		expect(second.data.map((row) => row.workItem.id)).toEqual([
			"item-004",
			"item-003",
			"item-002",
			"item-001",
			"item-000",
		]);
		expect(second.nextCursor).toBeNull();
		expect(second.hasMore).toBe(false);
		expect(
			new Set([...first.data, ...second.data].map((row) => row.workItem.id))
				.size,
		).toBe(55);
	});

	it("matches scalar context-free readiness for every bulk-owned fact", async () => {
		const { sqlite, db } = fixture();
		for (const id of [
			"ready",
			"capability",
			"risk",
			"blocked",
			"resource",
			"budget-org",
			"budget-project",
			"budget-case",
			"running",
			"expired",
		])
			seed(sqlite, id);
		sqlite
			.prepare(
				"UPDATE work_items SET required_capabilities='[\"repo\"]' WHERE id='capability'",
			)
			.run();
		sqlite
			.prepare("UPDATE work_items SET risk_level='high' WHERE id='risk'")
			.run();
		sqlite
			.prepare(
				"UPDATE work_items SET project_id='project' WHERE id='budget-project'",
			)
			.run();
		sqlite
			.prepare(
				"INSERT INTO work_item_relations VALUES ('rel-projection','org','ready','blocked','blocks','{}',?)",
			)
			.run(NOW);
		sqlite
			.prepare(
				"INSERT INTO work_resource_requirements VALUES ('org','resource','browser',1,?,?)",
			)
			.run(NOW, NOW);
		for (const [id, scopeType, scopeId] of [
			["envelope-org", "organization", "org"],
			["envelope-project", "project", "project"],
			["envelope-case", "case", "case"],
		] as const)
			sqlite
				.prepare(
					"INSERT INTO work_budget_envelopes (id,org_id,scope_type,scope_id,limit_micros,reservation_micros,created_at) VALUES (?,'org',?,?,100,10,?)",
				)
				.run(id, scopeType, scopeId, NOW);
		sqlite
			.prepare(
				"INSERT INTO work_case_items VALUES ('case-link','org','case','budget-case',?,NULL)",
			)
			.run(NOW);
		for (const [id, itemId, expiresAt] of [
			["attempt-running", "running", "2026-08-20T13:00:00.000Z"],
			["attempt-expired", "expired", "2026-08-20T11:00:00.000Z"],
		] as const)
			sqlite
				.prepare(
					"INSERT INTO work_attempts (id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata) VALUES (?,?,'org','tedi','worker','running',1,?,?,?,'{}')",
				)
				.run(id, itemId, NOW, NOW, expiresAt);

		const projection = await listWorkItemReadinessProjection(db, {
			orgId: "org",
			limit: 50,
			observedAt: NOW,
		});
		const byId = new Map(
			projection.data.map((row) => [row.workItem.id, row.readiness]),
		);
		for (const itemId of byId.keys())
			expect(byId.get(itemId)).toEqual(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: itemId,
					derivedAt: NOW,
				}),
			);
		expect(byId.get("ready")?.state).toBe("evaluation_required");
		expect(byId.get("capability")?.state).toBe("evaluation_required");
		expect(byId.get("risk")?.state).toBe("approval_blocked");
		expect(byId.get("blocked")?.state).toBe("dependencies_blocked");
		expect(byId.get("resource")?.state).toBe("evaluation_required");
		expect(byId.get("budget-org")?.state).toBe("evaluation_required");
		expect(byId.get("budget-project")?.state).toBe("evaluation_required");
		expect(byId.get("budget-case")?.state).toBe("evaluation_required");
		expect(byId.get("running")?.state).toBe("already_running");
		expect(byId.get("expired")?.state).toBe("evaluation_required");
		expect(
			projection.data.every((row) => row.readiness.derivedAt === NOW),
		).toBe(true);
	});
});

async function nativeCompletionFixture(mutation?: string) {
	let mutated = false;
	let ready = false;
	const sqlite = createMigratedSqlite();
	const db = createDbQueryClient(
		createD1Facade(sqlite, {
			maxBoundParams: 100,
			onPrepare(query, connection) {
				if (
					ready &&
					mutation &&
					!mutated &&
					/^update "work_items"/i.test(query)
				) {
					mutated = true;
					connection.exec(mutation);
				}
			},
		}),
	);
	const f = { sqlite, db };
	f.sqlite.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org','Fictional organization','native-fixture')",
	);
	f.sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,disposition,work_kind,risk_level,steward_type,steward_id,acceptance_contract,version,admission_spec_revision,created_at) VALUES ('native-target','org','Target','accepted','coding','high','tedi','native-steward',?,1,'target-spec',?)",
		)
		.run(CONTRACT, NOW);
	f.sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,disposition,acceptance_contract,version,admission_spec_revision,created_at) VALUES ('native-coordinator','org','Coordinator','accepted',?,1,'coordinator-spec',?)",
		)
		.run(CONTRACT, NOW);
	f.sqlite.exec(
		"INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('native-steward','org','Fictional steward','fictional-steward','active')",
	);
	f.sqlite.exec(
		"INSERT INTO organization_members(id,organization_id,descope_user_id,email,role,status) VALUES ('native-owner','org','owner-subject','owner@example.invalid','owner','active')",
	);
	const policy = { kernelRequestCoordinator: { enabled: true } };
	f.sqlite
		.prepare(
			"INSERT INTO policy_packs(id,organization_id,name,slug,status,version,definition) VALUES ('native-policy','org','Fixture','fixture','active',1,?)",
		)
		.run(JSON.stringify(policy));
	const sourceMetadata = {
		settlement: { mode: "commit", commitShas: ["a".repeat(40)] },
	};
	const at = new Date().toISOString();
	const leaseExpiresAt = new Date(Date.now() + 600_000).toISOString();
	f.sqlite.exec(
		"INSERT INTO external_agent_principals(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES ('fictional-agent','org','fixture-source','Fixture source','active','owner_user','owner-subject','user','owner-subject')",
	);
	f.sqlite
		.prepare(
			"INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,status,started_at,last_seen_at) VALUES ('source-session','org','fictional-agent','source-session-key','codex','fixture','fixture','fixture','fixture','explicit','active',?,?)",
		)
		.run(at, at);
	f.sqlite.exec(
		"INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('native-reviewer','org','Independent reviewer','fixture-reviewer','active')",
	);
	const proposal = await proposeWorkApproval(db, {
		id: "44444444-4444-4444-8444-444444444444",
		orgId: "org",
		workItemId: "native-target",
		workItemVersion: 1,
		authorityKey: "risk:high",
		proposal: { scope: "Fixture source execution with independent admission" },
		requesterType: "tedi",
		requesterId: "native-steward",
		approverType: "tedi",
		approverId: "native-reviewer",
		rationale: "Bounded high-risk source fixture for completion fencing",
		expiresAt: leaseExpiresAt,
		now: at,
	});
	await decideWorkApproval(db, {
		id: "55555555-5555-4555-8555-555555555555",
		orgId: "org",
		proposalId: proposal.id,
		expectedVersion: proposal.version,
		decision: "approved",
		deciderType: "tedi",
		deciderId: "native-reviewer",
		rationale:
			"Independent fixture reviewer confirms this exact bounded source scope",
		now: at,
	});
	f.sqlite
		.prepare(
			"INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) VALUES ('native-admission','org','native-coordinator',1,'coordinator-spec','tedi','native-steward','admitted',?,?,?)",
		)
		.run(at, leaseExpiresAt, at);
	f.sqlite
		.prepare(
			"INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) VALUES ('native-source-admission','org','native-target',1,'target-spec','external_agent','fictional-agent','source-session','source-session-key','admitted',?,?,?)",
		)
		.run(at, leaseExpiresAt, at);
	f.sqlite
		.prepare(
			"INSERT INTO work_attempts(id,admission_id,org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,expires_at,metadata) VALUES ('native-source','native-source-admission','org','native-target','external_agent','fictional-agent','source-session','source-session-key','finished','succeeded',1,?,?,?,?,?)",
		)
		.run(at, at, at, leaseExpiresAt, JSON.stringify(sourceMetadata));
	f.sqlite
		.prepare(
			"INSERT INTO work_attempts(id,admission_id,org_id,work_item_id,executor_type,executor_id,run_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES ('native-current','native-admission','org','native-coordinator','tedi','native-steward','native-child','running',1,?,?,?)",
		)
		.run(at, at, leaseExpiresAt);
	f.sqlite
		.prepare(
			"INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) VALUES ('native-next-admission','org','native-target',1,'target-spec','tedi','native-steward','admitted',?,?,?)",
		)
		.run(at, leaseExpiresAt, at);
	const targets = [
		{
			id: "native-target",
			expectedWorkItemVersion: 1,
			repositoryTargetId: "configured-os",
		},
	];
	const capabilityPlan = {
		version: "delegation-capabilities.v1",
		requiredCapabilities: ["work.steward_closeout"],
		allowedToolIds: ["read_steward_work", "complete_steward_work"],
		missingCapabilities: [],
		urls: [],
		outputIds: [],
		stewardCloseoutTargets: targets,
	};
	const metadata = {
		workItemId: "native-coordinator",
		redriveInput: {
			descopeUserId: "owner-subject",
			runtimeMetadata: { stewardCloseoutTargets: targets },
		},
		homeDelegation: {
			workOrder: { capabilityPlan },
		},
	};
	f.sqlite
		.prepare(
			"INSERT INTO kernel_runtime_runs(id,organization_id,conversation_id,status,delegated_tedi_id,child_run_id,metadata,created_at) VALUES ('native-home','org','native-conversation','running','native-steward','native-child',?,?)",
		)
		.run(JSON.stringify(metadata), at);
	const fence: NativeStewardCloseoutFence = {
		homeRunId: "native-home",
		runId: "native-child",
		linkedWorkItemId: "native-coordinator",
		coordinatorAttemptId: "native-current",
		coordinatorAdmissionId: "native-admission",
		ownerUserId: "owner-subject",
		tediId: "native-steward",
		targetWorkItemVersion: 1,
		sourceAttemptId: "native-source",
		sourceAttemptMetadata: sourceMetadata,
		sourceCommit: "a".repeat(40),
		repositoryTargetId: "configured-os",
		policyPackId: "native-policy",
		policyDefinition: JSON.stringify(policy),
		capabilityPlanJson: JSON.stringify(capabilityPlan),
		tediPolicyPackId: null,
		tediPolicyDefinition: null,
		autonomyLessonClasses: [],
	};
	const params = {
		orgId: "org",
		workItemId: "native-target",
		actor: { type: "tedi" as const, id: "native-steward" },
		expectedWorkItemVersion: 1,
		nativeStewardCloseout: fence,
		closingComment: {
			id: "native-home:steward-closeout:native-target:v1",
			body: "Verified source and managed delivery",
			metadata: { source: "native-steward-closeout.v1" },
		},
	};
	ready = true;
	return { ...f, params };
}

describe("atomic native steward completion", () => {
	it("completes only the frozen target and preserves its high implementation risk", async () => {
		const f = await nativeCompletionFixture();
		const result = await completeWorkItem(f.db, f.params);
		expect(result).toMatchObject({
			disposition: "completed",
			version: 2,
			riskLevel: "high",
		});
		expect(result.metadata?.completionCommentId).toBe(
			f.params.closingComment.id,
		);
		expect(await completeWorkItem(f.db, f.params)).toMatchObject({
			disposition: "completed",
			version: 2,
		});
		expect(
			f.sqlite
				.prepare(
					"SELECT count(*) AS count FROM work_events WHERE work_item_id='native-target' AND event_type='work.completed'",
				)
				.get()?.count,
		).toBe(1);
		f.sqlite.close();
	});
	it.each([
		[
			"target version",
			"UPDATE work_items SET version=2 WHERE id='native-target'",
		],
		[
			"steward",
			"UPDATE work_items SET steward_id='other' WHERE id='native-target'",
		],
		[
			"owner revoked",
			"UPDATE organization_members SET status='inactive' WHERE id='native-owner'",
		],
		[
			"tedi inactive",
			"UPDATE tedis SET status='inactive' WHERE id='native-steward'",
		],
		[
			"Home canceled",
			"UPDATE kernel_runtime_runs SET status='canceled' WHERE id='native-home'",
		],
		[
			"Home child",
			"UPDATE kernel_runtime_runs SET child_run_id='different' WHERE id='native-home'",
		],
		[
			"coordinator canceled",
			"UPDATE work_items SET disposition='cancelled' WHERE id='native-coordinator'",
		],
		[
			"coordinator expired",
			"UPDATE work_attempts SET expires_at='2020-01-01T00:00:00.000Z',version=version+1 WHERE id='native-current'",
		],
		[
			"newer failed Attempt",
			"INSERT INTO work_attempts(id,admission_id,org_id,work_item_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,expires_at) SELECT 'newer',id,org_id,work_item_id,executor_type,executor_id,'failed','failed',2,decided_at,decided_at,decided_at,expires_at FROM work_admissions WHERE id='native-next-admission'",
		],
		[
			"new active Attempt",
			"INSERT INTO work_attempts(id,admission_id,org_id,work_item_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) SELECT 'active-newer',id,org_id,work_item_id,executor_type,executor_id,'running',2,decided_at,decided_at,expires_at FROM work_admissions WHERE id='native-next-admission'",
		],
		[
			"policy changed",
			"UPDATE policy_packs SET definition=json_set(definition,'$.changed',1) WHERE id='native-policy'",
		],
		[
			"native tool revoked with target preserved",
			"UPDATE kernel_runtime_runs SET metadata=json_set(metadata,'$.homeDelegation.workOrder.capabilityPlan.allowedToolIds',json('[]')) WHERE id='native-home'",
		],
		[
			"bound target changed",
			"UPDATE kernel_runtime_runs SET metadata=json_set(metadata,'$.homeDelegation.workOrder.capabilityPlan.stewardCloseoutTargets[0].expectedWorkItemVersion',2) WHERE id='native-home'",
		],
	] as const)(
		"denies %s racing after verification but before the actual mutation",
		async (_, mutation) => {
			const f = await nativeCompletionFixture(mutation);
			await expect(completeWorkItem(f.db, f.params)).rejects.toBeInstanceOf(
				WorkFactoryError,
			);
			expect(
				f.sqlite
					.prepare(
						"SELECT disposition FROM work_items WHERE id='native-target'",
					)
					.get()?.disposition,
			).toBe("accepted");
			expect(
				f.sqlite
					.prepare("SELECT count(*) AS count FROM work_item_comments")
					.get()?.count,
			).toBe(0);
			f.sqlite.close();
		},
	);
});

it.each(["admission", "source snapshot", "source identity"])(
	"rejects a mismatched trusted %s proof against valid retained records",
	async (kind) => {
		const f = await nativeCompletionFixture();
		if (kind === "admission")
			f.params.nativeStewardCloseout.coordinatorAdmissionId = "other-admission";
		if (kind === "source snapshot")
			f.params.nativeStewardCloseout.sourceAttemptMetadata = {
				sourceCommit: "different",
			};
		if (kind === "source identity")
			f.params.nativeStewardCloseout.sourceAttemptId = "different-attempt";
		await expect(completeWorkItem(f.db, f.params)).rejects.toBeInstanceOf(
			WorkFactoryError,
		);
		expect(
			f.sqlite
				.prepare("SELECT disposition FROM work_items WHERE id='native-target'")
				.get()?.disposition,
		).toBe("accepted");
		f.sqlite.close();
	},
);

it.each(["tedi link", "tedi definition", "tedi status", "autonomy lesson"])(
	"atomically denies changed %s policy after approval",
	async (kind) => {
		const mutation =
			kind === "tedi link"
				? "UPDATE tedis SET policy_pack_id='native-linked-policy' WHERE id='native-steward'"
				: kind === "tedi definition"
					? "UPDATE policy_packs SET definition=json_set(definition,'$.requiresApproval',1) WHERE id='native-linked-policy'"
					: kind === "tedi status"
						? "UPDATE policy_packs SET status='retired' WHERE id='native-linked-policy'"
						: "INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES ('late-lesson','org','native-target','delegation.autonomy.corrected','user','historical-owner','{\"classId\":\"native:complete_steward_work\"}','2026-11-04T23:00:00Z')";
		const f = await nativeCompletionFixture(mutation);
		f.sqlite.exec(
			"INSERT INTO policy_packs(id,name,slug,status,version,definition) VALUES ('native-linked-policy','Linked policy','linked-policy','active',1,'{}')",
		);
		if (kind === "tedi definition" || kind === "tedi status") {
			f.sqlite.exec(
				"UPDATE tedis SET policy_pack_id='native-linked-policy' WHERE id='native-steward'",
			);
			f.params.nativeStewardCloseout.tediPolicyPackId = "native-linked-policy";
			f.params.nativeStewardCloseout.tediPolicyDefinition = "{}";
		}
		await expect(completeWorkItem(f.db, f.params)).rejects.toBeInstanceOf(
			WorkFactoryError,
		);
		expect(
			f.sqlite
				.prepare("SELECT disposition FROM work_items WHERE id='native-target'")
				.get()?.disposition,
		).toBe("accepted");
		expect(f.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		f.sqlite.close();
	},
);

describe("delegated lead-agent completion", () => {
	function delegatedFixture(
		options: { outcome?: string; metadata?: Record<string, unknown> } = {},
	) {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite
			.prepare(
				`INSERT INTO work_attempts (id,org_id,work_item_id,executor_type,executor_id,executor_session_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,expires_at,metadata)
				 VALUES ('settled-attempt','org','work','external_agent','worker','worker-session','finished',?,?,?,?,?,?,?)`,
			)
			.run(
				options.outcome ?? "succeeded",
				1,
				NOW,
				NOW,
				NOW,
				"2026-08-20T13:00:00.000Z",
				JSON.stringify(
					options.metadata ?? {
						settlement: { mode: "commit", commitShas: ["a".repeat(40)] },
					},
				),
			);
		const params = {
			orgId: "org",
			workItemId: "work",
			actor: {
				type: "external_agent" as const,
				id: "lead-agent",
				sessionId: "lead-session",
				delegatedCompletion: {
					onBehalfOf: { type: "user" as const, id: "owner" },
					attemptId: "settled-attempt",
				},
			},
			completedAt: NOW,
		};
		return { sqlite, db, params };
	}

	it.each([
		{ outcome: "succeeded" },
		{ outcome: "landed_unverified" },
		{ outcome: "succeeded", metadata: {} },
		{
			outcome: "succeeded",
			metadata: {
				settlement: {
					mode: "skill_revision",
					skillId: "skill",
					skillRevision: 1,
					skillRunId: "run",
					evidenceId: "evidence",
					evidenceUri: "skill://runs/run",
				},
			},
		},
	])(
		"completes $outcome with $metadata on behalf of the owner, attributed to the lead agent",
		async (options) => {
			const f = delegatedFixture(options);
			const result = await completeWorkItem(f.db, f.params);
			expect(result.disposition).toBe("completed");
			const event = f.sqlite
				.prepare(
					"SELECT actor_type,actor_id,payload FROM work_events WHERE work_item_id='work' AND event_type='work.completed'",
				)
				.get();
			expect(event?.actor_type).toBe("external_agent");
			expect(event?.actor_id).toBe("lead-agent");
			const payload = JSON.parse(event?.payload as string);
			expect(payload.onBehalfOf).toEqual({ type: "user", id: "owner" });
			expect(payload.delegatedAttemptId).toBe("settled-attempt");
			f.sqlite.close();
		},
	);

	it.each([
		["an unknown Attempt", { attemptId: "missing-attempt" }],
		["a failed settlement", { outcome: "failed", metadata: {} }],
		[
			"an unverified non-commit settlement",
			{ outcome: "landed_unverified", metadata: {} },
		],
		[
			"an unverified artifact settlement",
			{
				outcome: "landed_unverified",
				metadata: {
					settlement: {
						mode: "skill_revision",
						skillId: "skill",
						skillRevision: 1,
						skillRunId: "run",
						evidenceId: "evidence",
						evidenceUri: "skill://runs/run",
					},
				},
			},
		],
	])(
		"denies %s",
		async (
			_label,
			patch: {
				attemptId?: string;
				outcome?: string;
				metadata?: Record<string, unknown>;
			},
		) => {
			const f = delegatedFixture(patch);
			const params = patch.attemptId
				? {
						...f.params,
						actor: {
							...f.params.actor,
							delegatedCompletion: {
								...f.params.actor.delegatedCompletion,
								attemptId: patch.attemptId!,
							},
						},
					}
				: f.params;
			await expect(completeWorkItem(f.db, params)).rejects.toBeInstanceOf(
				WorkFactoryError,
			);
			expect(
				f.sqlite
					.prepare("SELECT disposition FROM work_items WHERE id='work'")
					.get()?.disposition,
			).toBe("accepted");
			f.sqlite.close();
		},
	);

	it("denies a newer Attempt and a non-agent actor carrying the proof", async () => {
		const f = delegatedFixture();
		f.sqlite
			.prepare(
				`INSERT INTO work_attempts (id,org_id,work_item_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,expires_at)
				 VALUES ('newer-attempt','org','work','tedi','other','finished','failed',2,?,?,?,?)`,
			)
			.run(NOW, NOW, NOW, "2026-08-20T13:00:00.000Z");
		await expect(completeWorkItem(f.db, f.params)).rejects.toBeInstanceOf(
			WorkFactoryError,
		);
		expect(
			f.sqlite
				.prepare("SELECT disposition FROM work_items WHERE id='work'")
				.get()?.disposition,
		).toBe("accepted");
		const g = delegatedFixture();
		await expect(
			completeWorkItem(g.db, {
				...g.params,
				actor: {
					type: "tedi",
					id: "worker",
					delegatedCompletion: g.params.actor.delegatedCompletion,
				},
			}),
		).rejects.toBeInstanceOf(WorkFactoryError);
		g.sqlite.close();
		f.sqlite.close();
	});
});
