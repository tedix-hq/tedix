import { proposeWorkApproval, decideWorkApproval } from "./approvals";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import type { NativeStewardCloseoutFence } from "./work-item-complete";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { installCoreChangeSink } from "../../core-store/work-change";
import { createDbQueryClient, type DbQueryClient } from "../../query-client";
import { createD1Facade, type D1FacadeOptions } from "../../test/d1-facade";
import { heartbeatWorkItemAttempt } from "./attempt-heartbeat";
import { settleWorkItemAttempt } from "./attempt-settlement";
import { startWorkItemAttempt } from "./attempts";
import { cancelWorkItem } from "./work-item-cancel";
import { completeWorkItem } from "./work-item-complete";
import { getGoalLoopWorkItemSnapshot } from "./work-item-create";
import { getWorkItemBySourceIntentId } from "@tedix/db/queries/work-items/work-item-reads";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import { getWorkItemEvidence, submitWorkItemEvidence } from "./evidence";
import { rethrowWorkAdmissionWriteError } from "./admission-record";
import { WorkFactoryError } from "./factory-state";
import { idleTargetCapabilities } from "./idle-reassignment";
import {
	deriveWorkItemReadiness,
	type WorkItemReadinessProjectionCursor,
} from "./readiness";
import { listWorkItemReadinessProjection } from "./readiness-projection";
import { scanWorkListReadiness } from "./list-readiness";

const NOW = "2026-08-20T12:00:00.000Z";
const at = (time: string) => `2026-08-20T${time}:00.000Z`;
const CONTRACT = JSON.stringify({
	version: 1,
	doneLooksLike: "Done when the named outcome is delivered",
});

function fixture(options?: D1FacadeOptions) {
	// Without foreign keys: only some cases seed an organizations row.
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`INSERT INTO tedis(id,organization_id,name,slug) VALUES ('worker','org','Worker','worker'),('one','org','One','one'),('two','org','Two','two'),('nova','org','Nova','nova');
		INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role) VALUES ('owner','org','owner','owner','owner@example.test','owner');
		INSERT INTO external_agent_principals(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES ('agent','org','agent','Agent','active','owner_user','owner','user','owner');
		INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES ('session','org','agent','external-key','codex','1','test','test','1','explicit','${NOW}','${NOW}'),('session-id','org','agent','external-key','claude','1','test','test','1','explicit','${NOW}','${NOW}');`);
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite, options)) };
}

describe("atomic hygiene cancellation", () => {
	// A concurrent comment as [org, author type, created at], or a past Attempt.
	const cases = {
		"recent-human": { comment: ["org", "user", NOW], kept: true },
		"unknown-human": { comment: ["org", "user", "unknown"], kept: true },
		"old-human": { comment: ["org", "user", "2026-08-17"], kept: false },
		machine: { comment: ["org", "tedi", NOW], kept: false },
		"other-org": { comment: ["other", "user", NOW], kept: false },
		attempt: { comment: null, kept: true },
	};
	for (const [activity, { comment, kept }] of Object.entries(cases))
		it(`fences concurrent ${activity} in the mutation statement`, async () => {
			let inserted = false;
			const { sqlite, db } = fixture({
				onPrepare(query, connection) {
					if (inserted || !/^update "work_items"/i.test(query)) return;
					inserted = true;
					if (comment)
						connection
							.prepare(
								"INSERT INTO work_item_comments (id,org_id,work_item_id,author_type,created_at,body) VALUES ('comment',?,'work',?,?,'Concurrent activity')",
							)
							.run(...comment);
					else
						connection.exec(
							`INSERT INTO work_attempts (id,admission_id,org_id,work_item_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,expires_at,finished_at) VALUES ('past','admission-work-worker','org','work','tedi','worker','failed','failed',1,'${NOW}','${NOW}','2026-08-20T13:00:00.000Z','${NOW}')`,
						);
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
			if (kept) {
				await expect(operation).rejects.toMatchObject({ code: "NOT_READY" });
				expect(countRows(sqlite, "work_events")).toBe(0);
			} else
				await expect(operation).resolves.toMatchObject({
					disposition: "cancelled",
				});
			expect(inserted).toBe(true);
			sqlite.close();
		});
});

function seed(sqlite: DatabaseSync, id: string, disposition = "accepted") {
	sqlite.exec(`INSERT INTO work_items
		(id,org_id,title,disposition,acceptance_contract,accountable_owner_type,accountable_owner_id,created_at,accepted_at,work_class,objective_id,admission_spec_revision)
		VALUES ('${id}','org','${id}','${disposition}','${CONTRACT}','system','test','${NOW}',${disposition === "accepted" ? `'${NOW}'` : "NULL"},'objective','objective','test-revision')`);
	if (disposition !== "accepted") return;
	const later = at("13:00");
	// [key, type, id, session, expiry]; decided at 10:00 so "one" lapses by NOW.
	for (const [key, type, executorId, session, expiry] of [
		["worker", "tedi", "worker", null, later],
		["one", "tedi", "one", null, at("11:00")],
		["two", "tedi", "two", null, later],
		["agent", "external_agent", "agent", "session", later],
		["agent-final", "external_agent", "agent", "session-id", later],
	] as const)
		sqlite
			.prepare(
				`INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) VALUES (?, 'org', ?, 1, 'test-revision', ?, ?, ?, ?, 'admitted', '2026-08-20T10:00:00.000Z', ?, ?)`,
			)
			.run(
				`admission-${id}-${key}`,
				id,
				type,
				executorId,
				session,
				session ? "external-key" : null,
				expiry,
				NOW,
			);
}

function tediAttemptInput(
	workItemId = "work",
	tediId = "worker",
	startedAt = NOW,
	expiresAt = at("13:00"),
) {
	return {
		orgId: "org",
		workItemId,
		admissionId: `admission-${workItemId}-${tediId}`,
		priceRunnerSample: async () => null,
		executor: { type: "tedi" as const, id: tediId },
		startedAt,
		expiresAt,
	};
}

function readinessAt(
	db: DbQueryClient,
	overrides?: Partial<Parameters<typeof deriveWorkItemReadiness>[1]>,
) {
	return deriveWorkItemReadiness(db, {
		orgId: "org",
		workItemId: "work",
		derivedAt: NOW,
		...overrides,
	});
}

function settleTedi(
	db: DbQueryClient,
	attemptId: string,
	tediId: string,
	outcome: "succeeded" | "failed",
	settledAt = NOW,
	workItemId = "work",
) {
	return settleWorkItemAttempt(db, {
		orgId: "org",
		workItemId,
		attemptId,
		executor: { type: "tedi", id: tediId },
		outcome,
		settledAt,
	});
}

function countRows(sqlite: DatabaseSync, from: string) {
	return sqlite.prepare(`SELECT count(*) AS n FROM ${from}`).get()?.n;
}

function agentAttemptInput(work: string, admission: string, sessionId: string) {
	return {
		priceRunnerSample: async () => null,
		orgId: "org",
		workItemId: work,
		admissionId: admission,
		executor: { type: "external_agent" as const, id: "agent" },
		sessionId,
		externalSessionKey: "external-key" as string | undefined,
		startedAt: NOW,
		expiresAt: at("13:00"),
	};
}

const evidenceInput = {
	orgId: "org",
	workItemId: "work",
	claimKey: "outcome",
	kind: "artifact" as const,
	submittedAt: NOW,
};

function dispositionOf(sqlite: DatabaseSync, id: string) {
	return sqlite.prepare("SELECT disposition FROM work_items WHERE id=?").get(id)
		?.disposition;
}

describe("artifact-neutral work factory", () => {
	it("holds canonical human requests across fresh clients, then permits pickup after resolution", async () => {
		const { sqlite, db } = fixture();
		sqlite.exec(
			"INSERT INTO organizations(id,name,slug) VALUES ('org','Fixture','fixture')",
		);
		seed(sqlite, "human-wait");
		sqlite.exec(`UPDATE work_items SET executor_type='external_agent', executor_id='codex', dispatch_state='ready' WHERE id='human-wait';
   INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
   VALUES ('ask','org','human-wait','question','Choose','Choose the input','tedi','worker','user','owner','${NOW}');`);
		const next = (executor: string) => tediAttemptInput("human-wait", executor);
		const readyItems = (client: DbQueryClient) =>
			listWorkItemsPage(client, {
				orgId: "org",
				dispatchReadyOnly: true,
				now: NOW,
			});
		const restarted = createDbQueryClient(createD1Facade(sqlite));
		expect(
			await readinessAt(restarted, { workItemId: "human-wait" }),
		).toMatchObject({
			ready: false,
			reasons: [{ detail: "Waiting on a person's answer to an open request" }],
		});
		expect((await readyItems(restarted)).data).toHaveLength(0);
		await expect(
			startWorkItemAttempt(restarted, next("worker")),
		).rejects.toThrow();
		// A resolving response closes the request through the production trigger.
		sqlite.exec(
			`INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at) VALUES ('answer','org','ask',2,'fence','user','owner','Use this input','answer',1,'${NOW}')`,
		);
		expect((await readinessAt(db, { workItemId: "human-wait" })).ready).toBe(
			true,
		);
		expect((await readyItems(db)).data).toHaveLength(1);
		const started = await startWorkItemAttempt(db, next("two"));
		// A wait on another Work's request could never resume this one.
		seed(sqlite, "parent");
		sqlite.exec(`INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
   VALUES ('parent-ask','org','parent','question','Choose','Choose for the parent','tedi','worker','user','owner','${NOW}');`);
		const waitOn = (interactionId: string) => ({
			orgId: "org",
			workItemId: "human-wait",
			attemptId: started.attempt.id,
			executor: next("two").executor,
			outcome: "waiting_on_user" as const,
			metadata: { laneResult: { outcome: "waiting_on_user", interactionId } },
			settledAt: NOW,
		});
		await expect(
			settleWorkItemAttempt(db, waitOn("parent-ask")),
		).rejects.toThrow(
			"NOT_READY: Interaction parent-ask belongs to Work parent, not Work human-wait, so an answer there cannot resume this Work.",
		);
		const settled = await settleWorkItemAttempt(db, waitOn("ask"));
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
		sqlite.exec(
			"INSERT INTO organizations(id,name,slug) VALUES ('org','Fixture','fixture')",
		);
		seed(sqlite, "original");
		seed(sqlite, "check");
		sqlite.exec(`UPDATE work_items SET review_of_work_item_id='original',
			metadata='{"reviewStep":"check","reviewExcludedSessionId":"session"}' WHERE id='check';`);
		sqlite.exec(`INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
			VALUES ('request','org','check','question','Check the outcome','Verify the result','system','tedix','user','owner','${NOW}');`);
		const readiness = () => readinessAt(db, { workItemId: "check" });
		expect(await readiness()).toMatchObject({
			ready: false,
			reasons: [{ detail: "Waiting on a person's answer to an open request" }],
		});
		// Reclassify the seeded request in place; delegation is not under test.
		sqlite.exec(`DROP TRIGGER work_interaction_delegation_guard;
			UPDATE work_interactions SET metadata='{"source":"deadline-decisions"}' WHERE id='request';`);
		expect(await readiness()).toMatchObject({ ready: true });
		const start = (sessionId: string, admissionId: string) =>
			startWorkItemAttempt(
				db,
				agentAttemptInput("check", admissionId, sessionId),
			);
		await expect(start("session", "admission-check-agent")).rejects.toThrow(
			"The session that handed in the result cannot check it",
		);
		await expect(
			start("session-id", "admission-check-agent-final"),
		).resolves.toMatchObject({
			attempt: { runtimeState: "running", executorSessionId: "session-id" },
		});
	});

	it("fences a queued lane start after the same Work version settles", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		const first = await startWorkItemAttempt(db, tediAttemptInput());
		await settleTedi(db, first.attempt.id, "worker", "succeeded");
		await expect(
			startWorkItemAttempt(db, tediAttemptInput("work", "two")),
		).rejects.toThrow("already has a settled result");
	});

	it("admits only one concurrent factory retry and cannot exceed the last retry slot", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "factory");
		sqlite.exec(
			`UPDATE work_items SET metadata='{"factoryCycle":{}}',max_attempts=2 WHERE id='factory'`,
		);
		const start = (key: string, at: string, expiresAt?: string) =>
			startWorkItemAttempt(db, tediAttemptInput("factory", key, at, expiresAt));
		const first = await start("one", at("10:30"), at("11:00"));
		const failed = await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "factory",
			attemptId: first.attempt.id,
			executor: { type: "tedi", id: "one" },
			outcome: "failed",
			summary:
				"Prepared output.\nRemaining blocker: owner authorization is missing.",
			settledAt: at("10:31"),
		});
		expect(failed.attempt.metadata.failureReason).toBe(
			"Remaining blocker: owner authorization is missing.",
		);

		const contenders = await Promise.allSettled([
			start("worker", at("12:02")),
			start("two", at("12:02")),
		]);
		const winners = contenders.filter(
			(result) => result.status === "fulfilled",
		);
		expect(winners).toHaveLength(1);
		const { id: winnerId, executorId } = winners[0]!.value.attempt;
		await settleTedi(
			db,
			winnerId,
			executorId,
			"failed",
			at("12:03"),
			"factory",
		);
		// The losing executor still has admission after the final retry settles.
		const unusedAdmission = executorId === "worker" ? "two" : "worker";
		await expect(start(unusedAdmission, at("12:04"))).rejects.toMatchObject({
			code: "NOT_READY",
		});
		expect(
			sqlite
				.prepare(
					"SELECT attempt_number FROM work_attempts WHERE work_item_id='factory' ORDER BY attempt_number",
				)
				.all(),
		).toEqual([{ attempt_number: 1 }, { attempt_number: 2 }]);
	});

	it("fails closed on malformed factory retry limits", async () => {
		for (const maxAttempts of [0, 6, null]) {
			const { sqlite, db } = fixture();
			seed(sqlite, "factory");
			sqlite.exec(
				`UPDATE work_items SET metadata='{"factoryCycle":{}}',max_attempts=${maxAttempts} WHERE id='factory'`,
			);
			await expect(
				startWorkItemAttempt(db, tediAttemptInput("factory")),
			).rejects.toMatchObject({ code: "NOT_READY" });
		}
	});
	it("resolves a Work Item by its org-scoped source intent", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite.exec("UPDATE work_items SET source_intent_id='child-run-1'");
		const lookup = (orgId: string) =>
			getWorkItemBySourceIntentId(db, { orgId, sourceIntentId: "child-run-1" });
		await expect(lookup("org")).resolves.toMatchObject({ id: "work" });
		await expect(lookup("other-org")).resolves.toBeNull();
	});

	it("counts objective completion independently from its bounded preview", async () => {
		const { sqlite, db } = fixture();
		for (const id of ["a", "b", "c"]) seed(sqlite, id);
		sqlite.exec("UPDATE work_items SET disposition='completed' WHERE id='a'");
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

	it("fences evidence to the active attempt and its exact Work, and closes it at completion", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite.exec("UPDATE work_items SET review_policy='none' WHERE id='work'");
		const { attempt } = await startWorkItemAttempt(db, tediAttemptInput());
		const changes = vi.fn();
		installCoreChangeSink(changes);
		onTestFinished(() => installCoreChangeSink());
		const submit = (digest?: string) =>
			submitWorkItemEvidence(db, {
				...evidenceInput,
				attemptId: attempt.id,
				uri: "artifact://result",
				digest,
				submittedBy: { type: "tedi", id: "worker" },
			});
		const evidence = await submit();
		expect(changes).toHaveBeenCalledExactlyOnceWith([
			{ orgId: "org", workItemId: "work" },
		]);
		const read = (orgId: string, workItemId: string) =>
			getWorkItemEvidence(db, { orgId, workItemId, evidenceId: evidence.id });
		expect((await read("org", "work"))?.id).toBe(evidence.id);
		await expect(read("other", "work")).resolves.toBeNull();
		await expect(read("org", "other")).resolves.toBeNull();

		const corrected = await submit("sha256:corrected");
		expect(corrected.id).not.toBe(evidence.id);
		await settleTedi(db, attempt.id, "worker", "succeeded");
		await expect(
			completeWorkItem(db, {
				orgId: "org",
				workItemId: "work",
				actor: { type: "system", id: "review" },
				completedAt: NOW,
			}),
		).resolves.toMatchObject({ disposition: "completed" });

		await expect(submit("sha256:late")).rejects.toMatchObject({
			code: "STALE_ATTEMPT",
		});
	});

	it("completes and records a closing comment atomically, including rollback", async () => {
		const { sqlite, db } = fixture();
		for (const id of ["work", "rollback"]) seed(sqlite, id);
		sqlite.exec(
			"UPDATE work_items SET acceptance_contract=NULL WHERE id='work'",
		);
		const params = {
			orgId: "org",
			workItemId: "work",
			actor: { type: "tedi" as const, id: "worker" },
			completedAt: NOW,
			closingComment: { id: "closing", body: "Completed with a verified SHA" },
		};
		const completed = await completeWorkItem(db, params);
		expect(completed.disposition).toBe("completed");
		const later = { ...params, completedAt: at("12:05") };
		expect(await completeWorkItem(db, later)).toMatchObject({
			disposition: "completed",
			version: completed.version,
			completedAt: completed.completedAt,
		});
		const completions = (id: string) =>
			countRows(
				sqlite,
				`work_events WHERE work_item_id='${id}' AND event_type='work.completed'`,
			);
		expect(completions("work")).toBe(1);
		expect(
			sqlite
				.prepare(
					"SELECT body,author_type AS type,author_id AS id FROM work_item_comments WHERE id='closing'",
				)
				.get(),
		).toEqual({ body: params.closingComment.body, ...params.actor });
		await expect(
			completeWorkItem(db, { ...params, workItemId: "rollback" }),
		).rejects.toThrow();
		expect(dispositionOf(sqlite, "rollback")).toBe("accepted");
		expect(completions("rollback")).toBe(0);
	});

	it("atomically replaces and prices the timed-out Attempt", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		const first = await startWorkItemAttempt(
			db,
			tediAttemptInput("work", "one", at("10:00"), at("11:00")),
		);
		// The reaped Attempt's last runner sample is priced in its expiry
		// statement: its row is immutable once expired.
		sqlite.exec(
			`UPDATE work_attempts SET metadata='{"runnerMetrics":{"modelId":"bedrock-model","usage":{"input":1000,"cached":0,"output":10,"reasoning":0}}}', version=version+1 WHERE id='${first.attempt.id}'`,
		);
		const second = await startWorkItemAttempt(db, {
			...tediAttemptInput("work", "two"),
			priceRunnerSample: async ({ metadata }) => ({
				...(metadata.runnerMetrics as Record<string, never>),
				costBasis: "metered_rate",
				estimatedCostUsd: 0.25,
				rateVersionIds: ["rate-1"],
			}),
		});
		expect(second.attempt.attemptNumber).toBe(2);
		expect(
			sqlite
				.prepare("SELECT runtime_state FROM work_attempts WHERE id=?")
				.get(first.attempt.id),
		).toEqual({ runtime_state: "expired" });
		expect(
			sqlite
				.prepare(
					"SELECT estimated_cost_usd FROM work_attempt_outcomes WHERE attempt_id=?",
				)
				.get(first.attempt.id),
		).toEqual({ estimated_cost_usd: 0.25 });
	});

	it("settles when a same-Attempt heartbeat lands between the settle's read and write", async () => {
		const { sqlite } = fixture();
		seed(sqlite, "work");
		const facade = createD1Facade(sqlite);
		const db = createDbQueryClient(facade);
		const { attempt } = await startWorkItemAttempt(db, tediAttemptInput());
		// Observed on a live Work Item: the executor's own heartbeat bumped the
		// version after the settle read it, so a valid settle was refused.
		const bumpVersion = sqlite.prepare(
			"UPDATE work_attempts SET version=version+1 WHERE id=?",
		);
		const settle = (work: string, attemptId: string, races: number) => {
			const original = facade.batch;
			facade.batch = (async (statements: Parameters<typeof original>[0]) => {
				if (races-- > 0) bumpVersion.run(attemptId);
				return original.call(facade, statements);
			}) as typeof facade.batch;
			const run = settleTedi(db, attemptId, "worker", "succeeded", NOW, work);
			return run.finally(() => (facade.batch = original));
		};
		const settled = await settle("work", attempt.id, 1);
		expect(settled.attempt).toMatchObject({
			id: attempt.id,
			outcome: "succeeded",
			runtimeState: "finished",
		});

		// A version that keeps moving is bounded: the settle gives up as stale.
		seed(sqlite, "work-2");
		const second = await startWorkItemAttempt(db, tediAttemptInput("work-2"));
		await expect(
			settle("work-2", second.attempt.id, Infinity),
		).rejects.toMatchObject({ code: "STALE_ATTEMPT" });
	});

	it("bounds renewal and rejects a stale heartbeat without changing authority", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		const { attempt } = await startWorkItemAttempt(
			db,
			tediAttemptInput("work", "worker", at("11:55")),
		);
		const heartbeat = (heartbeatAt: string, leaseTtlMs = 60_000) =>
			heartbeatWorkItemAttempt(db, {
				orgId: "org",
				workItemId: "work",
				attemptId: attempt.id,
				executor: { type: "tedi", id: "worker" },
				heartbeatAt,
				leaseTtlMs,
			});
		const renewed = await heartbeat(NOW);
		expect(renewed.expiresAt).toBe(at("12:01"));
		await expect(heartbeat(NOW, 100)).rejects.toMatchObject({
			code: "NOT_READY",
		});
		await expect(heartbeat(at("11:59"))).rejects.toMatchObject({
			code: "STALE_ATTEMPT",
		});
		const { heartbeatAt, expiresAt, version } = renewed;
		expect(
			sqlite
				.prepare(
					"SELECT heartbeat_at AS heartbeatAt, expires_at AS expiresAt, version FROM work_attempts WHERE id=?",
				)
				.get(attempt.id),
		).toEqual({ heartbeatAt, expiresAt, version });
		await expect(
			readinessAt(db, { derivedAt: "2026-08-20T12:00:30.000Z" }),
		).resolves.toMatchObject({ state: "already_running" });
	});

	it("requires and immutably fences external session keys", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		await expect(
			startWorkItemAttempt(db, {
				...agentAttemptInput("work", "admission-work-agent-final", "session"),
				externalSessionKey: undefined,
			}),
		).rejects.toMatchObject({ code: "NOT_READY" });
		const { attempt } = await startWorkItemAttempt(
			db,
			agentAttemptInput("work", "admission-work-agent", "session"),
		);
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

	it("rolls back attempt acquisition and evidence submission when their event insert fails", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite.exec(
			"CREATE TRIGGER reject_work_event BEFORE INSERT ON work_events BEGIN SELECT RAISE(ABORT, 'event rejected'); END;",
		);
		await expect(startWorkItemAttempt(db, tediAttemptInput())).rejects.toThrow(
			"event rejected",
		);
		const changes = vi.fn();
		installCoreChangeSink(changes);
		onTestFinished(() => installCoreChangeSink());
		await expect(
			submitWorkItemEvidence(db, {
				...evidenceInput,
				uri: "artifact://atomic",
				submittedBy: { type: "system", id: "system" },
			}),
		).rejects.toThrow("event rejected");
		expect(changes).not.toHaveBeenCalled();
		expect(countRows(sqlite, "work_attempts")).toBe(0);
		expect(countRows(sqlite, "work_evidence")).toBe(0);
	});

	it("fences completion and cancellation to the version authorized by the caller", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite.exec("UPDATE work_items SET version=2 WHERE id='work'");
		const caller = {
			orgId: "org",
			workItemId: "work",
			actor: { type: "tedi" as const, id: "nova" },
			expectedWorkItemVersion: 1,
		};
		await expect(
			completeWorkItem(db, { ...caller, completedAt: NOW }),
		).rejects.toMatchObject({ code: "NOT_READY" });
		await expect(
			cancelWorkItem(db, { ...caller, reason: "Superseded", cancelledAt: NOW }),
		).rejects.toMatchObject({
			code: "NOT_READY",
			message: expect.stringContaining("version 2, expected 1"),
		});
		expect(dispositionOf(sqlite, "work")).toBe("accepted");
		expect(countRows(sqlite, "work_events")).toBe(0);
	});

	it("names the live Attempt, not a terminal state, when it holds an accepted cancel, and never re-admits cancelled Work", async () => {
		// Incident 5008906a: reads said accepted and already_running while
		// cancel said "Terminal work cannot be cancelled".
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		const started = await startWorkItemAttempt(db, tediAttemptInput());
		const cancel = (at: string) =>
			cancelWorkItem(db, {
				orgId: "org",
				workItemId: "work",
				actor: { type: "system", id: "operator" },
				cancelledAt: at,
			});
		await expect(cancel(NOW)).rejects.toMatchObject({
			code: "NOT_READY",
			message: expect.stringContaining(started.attempt.id),
		});
		expect(dispositionOf(sqlite, "work")).toBe("accepted");
		expect(await readinessAt(db)).toMatchObject({
			ready: false,
			state: "already_running",
		});

		await settleTedi(db, started.attempt.id, "worker", "failed", at("12:01"));
		await expect(cancel(at("12:02"))).resolves.toMatchObject({
			disposition: "cancelled",
		});
		await expect(cancel(at("12:03"))).rejects.toThrow(
			"Terminal work cannot be cancelled: it is already cancelled",
		);
		expect(await readinessAt(db, { derivedAt: at("12:03") })).toMatchObject({
			ready: false,
			state: "terminal",
		});
		await expect(
			startWorkItemAttempt(db, tediAttemptInput("work", "two", at("12:03"))),
		).rejects.toThrow();
	});

	it("fails readiness closed for unevaluated budget and resources", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite.exec(`INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','work','browser',1,'${NOW}','${NOW}');
			INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('budget','org','work_item','work',100,10,'USD','${NOW}')`);
		const state = async (overrides?: Parameters<typeof readinessAt>[1]) =>
			(await readinessAt(db, overrides)).state;
		expect(await state()).toBe("evaluation_required");
		expect(
			await state({ budgetAdmissible: true, resourcesAvailable: false }),
		).toBe("resource_blocked");
	});

	it("reports a database review-guard abort as an admission refusal, not a fault", () => {
		const abort = new Error("Work is waiting on independent review");
		expect(() => rethrowWorkAdmissionWriteError(abort)).toThrow(
			expect.objectContaining({ rejectionCode: "evaluation_required" }),
		);
	});

	it.each([
		["expires_at", "work_admissions", "approval_blocked"],
		["org_id", "work_events", "stale_specification"],
	])("maps Postgres not-null violations on %s to %s", (column, table, code) => {
		const message = `null value in column "${column}" of relation "${table}" violates not-null constraint`;
		const wrapped = new Error("Failed query: insert into ...", {
			cause: new Error(message),
		});
		const bare = new Error("Failed query: insert into ...", {
			cause: Object.assign(new Error("constraint violation"), {
				code: "23502",
				column,
				table,
			}),
		});
		for (const error of [wrapped, bare])
			expect(() => rethrowWorkAdmissionWriteError(error)).toThrow(
				expect.objectContaining({ rejectionCode: code }),
			);
	});

	it("resolves the selected executor's linked capabilities for readiness", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work");
		sqlite.exec(`
			UPDATE work_items SET required_capabilities='["browser"]',version=2,admission_spec_revision='spec-2' WHERE id='work';
			INSERT INTO org_capabilities(id,organization_id,name,slug,pace_layer,created_at,updated_at)
			VALUES ('browser-id','org','Browser','browser','record','${NOW}','${NOW}');
			INSERT INTO capability_links(id,capability_id,organization_id,entity_kind,entity_id,created_at)
			VALUES ('browser-link','browser-id','org','external_agent','agent','${NOW}');
		`);
		const capabilitiesOf = (executor: string) =>
			idleTargetCapabilities(db, {
				orgId: "org",
				required: ["browser"],
				executor,
			});
		expect(await capabilitiesOf("opencode")).toEqual([]);
		const availableCapabilities = await capabilitiesOf("codex");
		await expect(
			readinessAt(db, { availableCapabilities }),
		).resolves.toMatchObject({ state: "ready" });
	});

	it("keyset-pages the priority-ordered queue with equal timestamps and concurrent updates", async () => {
		const { sqlite, db } = fixture();
		for (const id of "abcdefg") seed(sqlite, id);
		seed(sqlite, "proposed", "proposed");
		sqlite.exec(`INSERT INTO work_items
			(id,org_id,title,disposition,acceptance_contract,created_at,accepted_at,admission_spec_revision)
			VALUES ('other-org','other','Other','accepted','${CONTRACT}','${NOW}','${NOW}','test-revision');
			UPDATE work_items SET priority_level='high' WHERE id IN ('a','d');
			UPDATE work_items SET priority_level='low' WHERE id='g';
			UPDATE work_items SET start_at='2026-08-21T09:00:00.000Z' WHERE id='b';
			UPDATE work_items SET dispatch_state='held' WHERE id='e';
		`);
		const traverse = async (strip?: "priority") => {
			const seen: string[] = [];
			const states = new Set<string>();
			let cursor: WorkItemReadinessProjectionCursor | undefined;
			do {
				const page = await listWorkItemReadinessProjection(db, {
					orgId: "org",
					observedAt: NOW,
					limit: 2,
					cursor,
				});
				for (const { workItem, readiness } of page.data) {
					seen.push(workItem.id);
					states.add(readiness.state);
				}
				// A concurrent edit between pages must not move rows across the cursor.
				sqlite.exec(
					`UPDATE work_items SET updated_at='2026-08-20T12:0${seen.length}:00.000Z', title='edited' WHERE org_id='org'`,
				);
				cursor = page.nextCursor ?? undefined;
				if (cursor && strip) delete cursor.priority;
			} while (cursor);
			return { seen, states };
		};
		const current = await traverse();
		expect(current.seen).toEqual(["d", "a", "f", "e", "c", "b", "g"]);
		expect(current.states.size).toBeGreaterThan(1);
		// Cursors issued before they carried a priority continue the same order.
		expect((await traverse("priority")).seen).toEqual(current.seen);
	});

	it("counts list readiness from the readiness check, not the dispatch column", async () => {
		const { sqlite, db } = fixture();
		for (const id of ["runnable", "dated", "held", "executor-wait"])
			seed(sqlite, id);
		sqlite.exec(`
			UPDATE work_items SET executor_type='external_agent', executor_id='codex', dispatch_state='ready';
			UPDATE work_items SET start_at='2026-08-21T09:00:00.000Z' WHERE id='dated';
			UPDATE work_items SET dispatch_state='held' WHERE id='held';
			UPDATE work_items SET metadata = json_object('runBlock', json_object(
				'kind', 'capability', 'version', version, 'reroute', json('false'),
				'detail', 'Waiting for an executor with inventory access'
			)) WHERE id='executor-wait';
		`);
		const scan = await scanWorkListReadiness(db, { orgId: "org" }, NOW);
		expect(scan.counts).toEqual({
			ready: 1,
			notReady: 3,
			notReadyByReason: { not_before: 2, evaluation_required: 1 },
			truncated: false,
		});
		const byState: Record<string, number> = {};
		for (const { readiness } of scan.rows)
			if (!readiness.ready)
				byState[readiness.state] = (byState[readiness.state] ?? 0) + 1;
		expect(scan.counts.notReadyByReason).toEqual(byState);
		for (const { item, readiness } of scan.rows) {
			const single = await readinessAt(db, { workItemId: item.id });
			expect([item.id, readiness.state, readiness.reason]).toEqual([
				item.id,
				single.state,
				single.reasons[0]?.detail ?? null,
			]);
		}
	});
});

async function nativeCompletionFixture(mutation?: string) {
	let mutated = !mutation;
	let ready = false;
	const sqlite = createMigratedSqlite();
	const db = createDbQueryClient(
		createD1Facade(sqlite, {
			maxBoundParams: 100,
			onPrepare(query, connection) {
				if (!ready || mutated || !/^update "work_items"/i.test(query)) return;
				mutated = true;
				connection.exec(mutation!);
			},
		}),
	);
	const policy = { kernelRequestCoordinator: { enabled: true } };
	const sourceMetadata = {
		settlement: { mode: "commit", commitShas: ["a".repeat(40)] },
	};
	const at = new Date().toISOString();
	const leaseExpiresAt = new Date(Date.now() + 600_000).toISOString();
	sqlite.exec(`
		INSERT INTO organizations(id,name,slug) VALUES ('org','Fictional organization','native-fixture');
		INSERT INTO work_items(id,org_id,title,disposition,work_kind,risk_level,steward_type,steward_id,acceptance_contract,version,admission_spec_revision,created_at) VALUES ('native-target','org','Target','accepted','coding','high','tedi','native-steward','${CONTRACT}',1,'target-spec','${NOW}');
		INSERT INTO work_items(id,org_id,title,disposition,acceptance_contract,version,admission_spec_revision,created_at) VALUES ('native-coordinator','org','Coordinator','accepted','${CONTRACT}',1,'coordinator-spec','${NOW}');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('native-steward','org','Fictional steward','fictional-steward','active'),('native-reviewer','org','Independent reviewer','fixture-reviewer','active');
		INSERT INTO organization_members(id,organization_id,descope_user_id,email,role,status) VALUES ('native-owner','org','owner-subject','owner@example.invalid','owner','active');
		INSERT INTO policy_packs(id,organization_id,name,slug,status,version,definition,published_at) VALUES ('native-policy','org','Fixture','fixture','active',1,'${JSON.stringify(policy)}','2026-01-01T00:00:00.000Z');
		INSERT INTO external_agent_principals(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES ('fictional-agent','org','fixture-source','Fixture source','active','owner_user','owner-subject','user','owner-subject');
		INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,status,started_at,last_seen_at) VALUES ('source-session','org','fictional-agent','source-session-key','codex','fixture','fixture','fixture','fixture','explicit','active','${at}','${at}');
	`);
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
	sqlite.exec(`
		INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) VALUES
			('native-admission','org','native-coordinator',1,'coordinator-spec','tedi','native-steward',NULL,NULL,'admitted','${at}','${leaseExpiresAt}','${at}'),
			('native-source-admission','org','native-target',1,'target-spec','external_agent','fictional-agent','source-session','source-session-key','admitted','${at}','${leaseExpiresAt}','${at}');
		INSERT INTO work_attempts(id,admission_id,org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,expires_at,metadata) VALUES ('native-source','native-source-admission','org','native-target','external_agent','fictional-agent','source-session','source-session-key','finished','succeeded',1,'${at}','${at}','${at}','${leaseExpiresAt}','${JSON.stringify(sourceMetadata)}');
		INSERT INTO work_attempts(id,admission_id,org_id,work_item_id,executor_type,executor_id,run_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES ('native-current','native-admission','org','native-coordinator','tedi','native-steward','native-child','running',1,'${at}','${at}','${leaseExpiresAt}');
		INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) VALUES ('native-next-admission','org','native-target',1,'target-spec','tedi','native-steward','admitted','${at}','${leaseExpiresAt}','${at}');
	`);
	const target = { id: "native-target", repositoryTargetId: "configured-os" };
	const targets = [{ ...target, expectedWorkItemVersion: 1 }];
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
		homeDelegation: { workOrder: { capabilityPlan } },
	};
	sqlite.exec(
		`INSERT INTO kernel_runtime_runs(id,organization_id,conversation_id,status,delegated_tedi_id,child_run_id,metadata,created_at) VALUES ('native-home','org','native-conversation','running','native-steward','native-child','${JSON.stringify(metadata)}','${at}')`,
	);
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
	return { sqlite, db, params };
}

async function expectNativeCompletionRefused(
	fixture: Awaited<ReturnType<typeof nativeCompletionFixture>>,
) {
	const { sqlite, db, params } = fixture;
	await expect(completeWorkItem(db, params)).rejects.toBeInstanceOf(
		WorkFactoryError,
	);
	expect(dispositionOf(sqlite, "native-target")).toBe("accepted");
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
			countRows(
				f.sqlite,
				"work_events WHERE work_item_id='native-target' AND event_type='work.completed'",
			),
		).toBe(1);
		f.sqlite.close();
	});
	it.each(
		Object.entries({
			"target version":
				"UPDATE work_items SET version=2 WHERE id='native-target'",
			steward:
				"UPDATE work_items SET steward_id='other' WHERE id='native-target'",
			"owner revoked":
				"UPDATE organization_members SET status='inactive' WHERE id='native-owner'",
			"tedi inactive":
				"UPDATE tedis SET status='inactive' WHERE id='native-steward'",
			"Home canceled":
				"UPDATE kernel_runtime_runs SET status='canceled' WHERE id='native-home'",
			"Home child":
				"UPDATE kernel_runtime_runs SET child_run_id='different' WHERE id='native-home'",
			"coordinator canceled":
				"UPDATE work_items SET disposition='cancelled' WHERE id='native-coordinator'",
			"coordinator expired":
				"UPDATE work_attempts SET expires_at='2020-01-01T00:00:00.000Z',version=version+1 WHERE id='native-current'",
			"newer failed Attempt":
				"INSERT INTO work_attempts(id,admission_id,org_id,work_item_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,expires_at) SELECT 'newer',id,org_id,work_item_id,executor_type,executor_id,'failed','failed',2,decided_at,decided_at,decided_at,expires_at FROM work_admissions WHERE id='native-next-admission'",
			"policy changed":
				"UPDATE policy_packs SET definition=json_set(definition,'$.changed',1) WHERE id='native-policy'",
			"native tool revoked with target preserved":
				"UPDATE kernel_runtime_runs SET metadata=json_set(metadata,'$.homeDelegation.workOrder.capabilityPlan.allowedToolIds',json('[]')) WHERE id='native-home'",
		}),
	)(
		"denies %s racing after verification but before the actual mutation",
		async (_, mutation) => {
			const f = await nativeCompletionFixture(mutation);
			await expectNativeCompletionRefused(f);
			expect(countRows(f.sqlite, "work_item_comments")).toBe(0);
			f.sqlite.close();
		},
	);
});

it.each(
	Object.entries({
		admission: { coordinatorAdmissionId: "other-admission" },
		"source snapshot": { sourceAttemptMetadata: { sourceCommit: "different" } },
		"source identity": { sourceAttemptId: "different-attempt" },
	}),
)(
	"rejects a mismatched trusted %s proof against valid retained records",
	async (_, patch) => {
		const f = await nativeCompletionFixture();
		Object.assign(f.params.nativeStewardCloseout, patch);
		await expectNativeCompletionRefused(f);
		f.sqlite.close();
	},
);

it.each(
	Object.entries({
		"tedi link":
			"UPDATE tedis SET policy_pack_id='native-linked-policy' WHERE id='native-steward'",
		"tedi definition":
			"UPDATE policy_packs SET definition=json_set(definition,'$.requiresApproval',1) WHERE id='native-linked-policy'",
		"tedi status":
			"UPDATE policy_packs SET status='retired' WHERE id='native-linked-policy'",
		"autonomy lesson":
			"INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES ('late-lesson','org','native-target','delegation.autonomy.corrected','user','historical-owner','{\"classId\":\"native:complete_steward_work\"}','2026-11-04T23:00:00Z')",
	}),
)(
	"atomically denies changed %s policy after approval",
	async (kind, mutation) => {
		const f = await nativeCompletionFixture(mutation);
		f.sqlite.exec(
			"INSERT INTO policy_packs(id,name,slug,status,version,definition,published_at) VALUES ('native-linked-policy','Linked policy','linked-policy','active',1,'{}','2026-01-01T00:00:00.000Z')",
		);
		if (kind === "tedi definition" || kind === "tedi status") {
			f.sqlite.exec(
				"UPDATE tedis SET policy_pack_id='native-linked-policy' WHERE id='native-steward'",
			);
			f.params.nativeStewardCloseout.tediPolicyPackId = "native-linked-policy";
			f.params.nativeStewardCloseout.tediPolicyDefinition = "{}";
		}
		await expectNativeCompletionRefused(f);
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
		const metadata = options.metadata ?? {
			settlement: { mode: "commit", commitShas: ["a".repeat(40)] },
		};
		sqlite.exec(
			`INSERT INTO work_attempts (id,admission_id,org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,expires_at,metadata)
			 VALUES ('settled-attempt','admission-work-agent','org','work','external_agent','agent','session','external-key','finished','${options.outcome ?? "succeeded"}',1,'${NOW}','${NOW}','${NOW}','2026-08-20T13:00:00.000Z','${JSON.stringify(metadata)}')`,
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

	async function expectRefused(
		f: ReturnType<typeof delegatedFixture>,
		params: Parameters<typeof completeWorkItem>[1] = f.params,
	) {
		await expect(completeWorkItem(f.db, params)).rejects.toBeInstanceOf(
			WorkFactoryError,
		);
		expect(dispositionOf(f.sqlite, "work")).toBe("accepted");
		f.sqlite.close();
	}

	it.each([
		{ outcome: "landed_unverified" },
		{ outcome: "succeeded", metadata: {} },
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
				.get()!;
			expect(event).toMatchObject({
				actor_type: "external_agent",
				actor_id: "lead-agent",
			});
			expect(JSON.parse(event.payload as string)).toMatchObject({
				onBehalfOf: { type: "user", id: "owner" },
				delegatedAttemptId: "settled-attempt",
			});
			f.sqlite.close();
		},
	);

	it.each([
		["an unknown Attempt", { attemptId: "missing-attempt" }],
		["a failed settlement", { outcome: "failed", metadata: {} }],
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
	])("denies %s", async (_label, patch: Record<string, unknown>) => {
		const f = delegatedFixture(patch);
		if (typeof patch.attemptId === "string")
			f.params.actor.delegatedCompletion.attemptId = patch.attemptId;
		await expectRefused(f);
	});

	it("denies a newer Attempt and a non-agent actor carrying the proof", async () => {
		const f = delegatedFixture();
		f.sqlite.exec(
			`INSERT INTO work_attempts (id,admission_id,org_id,work_item_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,expires_at)
			 VALUES ('newer-attempt','admission-work-two','org','work','tedi','two','finished','failed',2,'${NOW}','${NOW}','${NOW}','2026-08-20T13:00:00.000Z')`,
		);
		await expectRefused(f);
		const g = delegatedFixture();
		await expectRefused(g, {
			...g.params,
			actor: {
				type: "tedi",
				id: "worker",
				delegatedCompletion: g.params.actor.delegatedCompletion,
			},
		});
	});
});
