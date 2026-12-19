import { settleWorkItemAttempt } from "./attempt-settlement";
import { startWorkItemAttempt } from "./attempts";
import { previewWorkAdmission } from "./admission-record";
import { settleRecoveredRepositoryShipObservations } from "../repository-observer-settlement";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient, type DbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import type { ListWorkItemsPageOptions } from "./work-item-list-filters";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import { deriveWorkItemReadiness } from "./readiness";
import { listWorkItemReadinessProjection } from "./readiness-projection";

const migration = "20261022073425_work_items_lane_dispatch_indexes";
const backfill = "20261115163121_lane_ready_requires_state";
const executionContract = "20261118053954_work_item_execution_contract";
// The current Work row reads these generated columns.
const generatedColumns = "20261118171241_generated_json_columns";

// Build the chain-prefix template at collection, not inside a timed test on a
// shared machine.
createMigratedSqlite({
	beforeMigration: migration,
	foreignKeys: false,
}).close();

function dispatchPage(
	db: DbQueryClient,
	options: Partial<ListWorkItemsPageOptions> = {},
) {
	return listWorkItemsPage(db, {
		orgId: "o",
		disposition: "accepted",
		dispatchReadyOnly: true,
		now: "2026-11-22T00:00:00.000Z",
		...options,
	});
}

async function dispatchIds(
	db: DbQueryClient,
	options?: Partial<ListWorkItemsPageOptions>,
) {
	return (await dispatchPage(db, options)).data.map(({ id }) => id);
}

describe("lane dispatch indexes", () => {
	it("backfills missing plans and searches the ready index after state changes", async () => {
		const sqlite = createMigratedSqlite({
			beforeMigration: migration,
			foreignKeys: false,
		});
		sqlite.exec(`
			WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<22000)
			INSERT INTO work_items(id,org_id,title,disposition,metadata,created_at,admission_spec_revision)
			SELECT printf('%05d',i),'org-1','Lane','accepted',
				CASE WHEN i=1 THEN '{"executor":"codex"}'
				WHEN i=2 THEN '{"executor":"devin","laneDispatch":{"state":"ready"}}'
				WHEN i=3 THEN '{"executor":"codex","laneDispatch":null}'
				ELSE '{"executor":"codex","laneDispatch":{"state":"held"}}' END,
				'2026-10-22T00:00:00Z','revision-1' FROM n;
			INSERT INTO work_items(id,org_id,title,disposition,metadata,created_at,admission_spec_revision)
			VALUES('bad','org-2','Malformed','accepted','{"executor":{"kind":"codex"},"laneDispatch":{"state":"later"},"laneExecution":{"delegationDepth":"deep","maxAttempts":99},"budgetShareMicros":"all"}','2026-10-22T00:00:00Z','revision-1');
			INSERT INTO work_items(id,org_id,title,disposition,metadata,created_at,admission_spec_revision)
			VALUES('invalid-root','org-2','Invalid roots','accepted',json_object('rootWorkItemId','11111111-1111-4111-8111-111111-11111','rootGoal',printf('%10001s','x')),'2026-10-22T00:00:00Z','revision-1');
			INSERT INTO work_items(id,org_id,title,disposition,metadata,created_at,admission_spec_revision)
			VALUES('empty-executor','org-2','Empty executor','accepted',json_object('executor',''),'2026-10-22T00:00:00Z','revision-1');
			INSERT INTO work_items(id,org_id,title,disposition,metadata,created_at,admission_spec_revision)
			VALUES('oversized-executor','org-2','Oversized executor','accepted',json_object('executor',printf('%301s','x')),'2026-10-22T00:00:00Z','revision-1');
			INSERT INTO work_items(id,org_id,title,disposition,metadata,created_at,admission_spec_revision)
			VALUES('legacy-factory','org-2','Legacy factory','accepted','{"factoryCycle":{"maxAttempts":3}}','2026-10-22T00:00:00Z','revision-1');
		`);
		for (const name of [
			migration,
			backfill,
			executionContract,
			generatedColumns,
			// Work deferral reads exact-call approvals by Work.
			"20261122130020_runner_lookup_indexes",
			"20261128113748_work_priority",
			"20261130174254_work_review_policy",
			"20261130203457_melted_lethal_legion",
		])
			sqlite.exec(
				readFileSync(
					new URL(`../../../drizzle/${name}/migration.sql`, import.meta.url),
					"utf8",
				).replaceAll("--> statement-breakpoint", ""),
			);
		sqlite.exec("ANALYZE work_items");
		const queries: string[] = [];
		const db = createDbQueryClient(
			createD1Facade(sqlite, {
				onPrepare: (query) => queries.push(query),
			}),
		);
		for (const [executor, total] of [
			["codex", 2],
			[["codex", "devin"], 3],
		] satisfies [string | string[], number][]) {
			expect(
				await dispatchPage(db, {
					orgId: "org-1",
					executor,
					limit: 1,
				}),
			).toMatchObject({ total, data: [{ id: "00001" }] });
		}
		for (const query of queries) {
			const plan = (
				sqlite
					.prepare(`EXPLAIN QUERY PLAN ${query}`)
					.all(...Array.from(query.matchAll(/\?/g), () => null)) as {
					detail: string;
				}[]
			)
				.map((row) => row.detail)
				.join("\n");
			expect(plan, query).toContain(
				"idx_work_items_lane_ready (org_id=? AND disposition=?",
			);
			expect(plan).not.toMatch(/SCAN work_items/);
		}
		sqlite.exec(
			`UPDATE work_items SET executor_type='external_agent', executor_id='codex', dispatch_state='ready' WHERE id='00004'`,
		);
		expect(
			await dispatchIds(db, { orgId: "org-1", executor: "codex" }),
		).toEqual(["00001", "00003", "00004"]);
		expect(
			sqlite
				.prepare(
					"SELECT executor_type,executor_id,dispatch_state,json_extract(metadata,'$.executor') AS legacy_executor,json_extract(metadata,'$.laneDispatch.state') AS legacy_state FROM work_items WHERE id='00001'",
				)
				.get(),
		).toEqual({
			executor_type: "external_agent",
			executor_id: "codex",
			dispatch_state: "ready",
			legacy_executor: "codex",
			legacy_state: "ready",
		});
		expect(
			sqlite
				.prepare(
					"SELECT executor_type,executor_id,dispatch_state,delegation_depth,max_attempts,budget_share_micros,json_extract(metadata,'$.executor') AS legacy_executor FROM work_items WHERE id='bad'",
				)
				.get(),
		).toEqual({
			executor_type: null,
			executor_id: null,
			dispatch_state: null,
			delegation_depth: null,
			max_attempts: null,
			budget_share_micros: null,
			legacy_executor: '{"kind":"codex"}',
		});
		expect(
			sqlite
				.prepare(
					"SELECT root_work_item_id,root_goal FROM work_items WHERE id='invalid-root'",
				)
				.get(),
		).toEqual({ root_work_item_id: null, root_goal: null });
		for (const id of ["empty-executor", "oversized-executor"]) {
			expect(
				sqlite
					.prepare(
						"SELECT executor_type,executor_id FROM work_items WHERE id=?",
					)
					.get(id),
			).toEqual({ executor_type: null, executor_id: null });
		}
		expect(
			sqlite
				.prepare(
					"SELECT max_attempts,json_extract(metadata,'$.factoryCycle.maxAttempts') AS legacy_max_attempts FROM work_items WHERE id='legacy-factory'",
				)
				.get(),
		).toEqual({ max_attempts: 3, legacy_max_attempts: 3 });
	});
});

describe("dispatch order and readiness", () => {
	it("orders ready Work by priority, due date, then oldest", async () => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		sqlite.exec(`
			INSERT INTO work_items(id,org_id,title,disposition,dispatch_state,priority_level,due_date,created_at,admission_spec_revision,executor_type,executor_id)
			VALUES
				('normal','o','Task','accepted','ready','normal',NULL,'2026-01-01','r','external_agent','codex'),
				('urgent','o','Task','accepted','ready','urgent',NULL,'2026-03-01','r','external_agent','codex'),
				('late','o','Task','accepted','ready','high','2026-12-01','2026-02-01','r','external_agent','codex'),
				('early-new','o','Task','accepted','ready','high','2026-11-01','2026-02-03','r','external_agent','codex'),
				('early-old','o','Task','accepted','ready','high','2026-11-01','2026-02-02','r','external_agent','codex'),
				('undated','o','Task','accepted','ready','high',NULL,'2026-01-01','r','external_agent','codex');
		`);
		const db = createDbQueryClient(createD1Facade(sqlite));
		expect(await dispatchIds(db)).toEqual([
			"urgent",
			"early-old",
			"early-new",
			"late",
			"undated",
			"normal",
		]);
	});

	it("keeps Work off the ready list until its start date and says so in readiness", async () => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		const row = sqlite.prepare(
			`INSERT INTO work_items(id,org_id,title,disposition,executor_type,executor_id,dispatch_state,start_at,created_at,admission_spec_revision,work_class,purpose_exception_expires_at) VALUES(?,'o','t','accepted','external_agent','codex','ready',?,'2026-01-01','r','maintenance','2026-11-30T00:00:00.000Z')`,
		);
		row.run("undated", null);
		row.run("started", "2026-11-01T00:00:00.000Z");
		row.run("waiting", "2026-11-07T00:00:00.000Z");
		const db = createDbQueryClient(createD1Facade(sqlite));
		const early = "2026-11-04T00:04:00.000Z";
		const due = "2026-11-07T00:00:00.000Z";
		const ready = async (now: string) =>
			(await dispatchIds(db, { now })).sort();
		expect(await ready(early)).toEqual(["started", "undated"]);
		expect(await ready(due)).toEqual(["started", "undated", "waiting"]);
		// Only the runners' ready list leaves it out.
		expect(
			(await listWorkItemsPage(db, { orgId: "o", now: early })).total,
		).toBe(3);

		const readiness = (derivedAt: string) =>
			deriveWorkItemReadiness(db, {
				orgId: "o",
				workItemId: "waiting",
				derivedAt,
			});
		expect(await readiness(early)).toMatchObject({
			state: "not_before",
			reasons: [
				{
					code: "not_before",
					detail: expect.stringContaining(due),
				},
			],
		});
		expect((await readiness(due)).ready).toBe(true);
	});

	it("a held plan reports held in readiness and its release returns the Work to its executor's list", async () => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		const db = createDbQueryClient(createD1Facade(sqlite));
		sqlite.exec(
			`INSERT INTO work_items(id,org_id,title,disposition,executor_type,executor_id,dispatch_state,created_at,admission_spec_revision,work_class,purpose_exception_expires_at)
			VALUES('held','o','Parked task','accepted','external_agent','codex','held','2026-01-01','r','maintenance','2026-11-30T00:00:00.000Z'),
			('free','o','Ready task','accepted','external_agent','codex','ready','2026-01-01','r','maintenance','2026-11-30T00:00:00.000Z')`,
		);
		const now = "2026-11-22T00:00:00.000Z";
		const readiness = () =>
			deriveWorkItemReadiness(db, {
				orgId: "o",
				workItemId: "held",
				derivedAt: now,
			});
		const listed = async () =>
			(await dispatchIds(db, { executor: "codex", now })).sort();
		expect((await readiness()).state).toBe("evaluation_required");
		await updateWorkItemSpecification(db, {
			orgId: "o",
			workItemId: "held",
			actor: { type: "external_agent", id: "codex" },
			laneDispatch: {
				state: "held",
				reason: "3 runs failed on this version of the task",
			},
		});
		expect((await readiness()).reasons).toEqual([
			{
				code: "evaluation_required",
				detail: "3 runs failed on this version of the task",
			},
		]);
		expect(await listed()).toEqual(["free"]);
		await updateWorkItemSpecification(db, {
			orgId: "o",
			workItemId: "held",
			actor: { type: "user", id: "owner" },
			description: "A repaired brief",
		});
		expect((await readiness()).ready).toBe(true);
		expect(await listed()).toEqual(["free", "held"]);
	});
});

it("keeps undated deferrals out of dispatch and admission until relevant state changes", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	try {
		const db = createDbQueryClient(createD1Facade(sqlite));
		const now = "2026-11-26T01:00:00.000Z";
		sqlite.exec(`INSERT INTO tedis(id,organization_id,name,slug) VALUES('fictional','o','Executor','executor');
			INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision,work_class,purpose_exception_expires_at)
			VALUES('deferred','o','Waiting task','accepted','2026-01-01','r','maintenance','2026-11-30T00:00:00.000Z'),
			('dependency','o','Dependency','completed','2026-01-01','r','maintenance','2026-11-30T00:00:00.000Z');
			UPDATE work_items SET executor_type='tedi', executor_id='fictional', dispatch_state='ready' WHERE id='deferred';
			INSERT INTO work_item_relations(id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at) VALUES('r','o','dependency','deferred','blocks','2026-01-01');`);
		const admission =
			sqlite.prepare(`INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
			VALUES(?,'o','deferred',1,'r','tedi','fictional','admitted',?,'2026-11-30',?)`);
		const attempt =
			sqlite.prepare(`INSERT INTO work_attempts(id,org_id,work_item_id,admission_id,attempt_number,runtime_state,outcome,executor_type,executor_id,started_at,heartbeat_at,finished_at,expires_at,metadata)
			VALUES(?,'o','deferred',?,?,'cancelled','cancelled','tedi','fictional',?,?,?,'2026-11-30',
				json_object('laneResult',json_object('outcome','deferred','reason',?)))`);
		const readiness = (at = now) =>
			deriveWorkItemReadiness(db, {
				orgId: "o",
				workItemId: "deferred",
				derivedAt: at,
			});
		const dispatched = (nowAt = now) =>
			dispatchIds(db, {
				executor: "fictional",
				executorType: "tedi",
				now: nowAt,
			});
		const startFromAdmission = (at = now) =>
			startWorkItemAttempt(db, {
				priceRunnerSample: async () => null,
				orgId: "o",
				workItemId: "deferred",
				admissionId: "pending-admission",
				executor: { type: "tedi", id: "fictional" },
				startedAt: at,
				expiresAt: "2026-11-30",
			});
		const preview = () =>
			previewWorkAdmission(db, {
				orgId: "o",
				workItemId: "deferred",
				expectedWorkItemVersion: 1,
				expectedAdmissionSpecRevision: "r",
				executorType: "tedi",
				executorId: "fictional",
				now,
			});
		const defer = (number: number, date: string, reason: string) => {
			const startedAt = `${date}T01:00:00.000Z`;
			const finishedAt = `${date}T01:05:00.000Z`;
			const admissionId = `admission-${number}`;
			admission.run(admissionId, startedAt, startedAt);
			attempt.run(
				`attempt-${number}`,
				admissionId,
				number,
				startedAt,
				finishedAt,
				finishedAt,
				reason,
			);
		};
		// Changed prose is not evidence that the underlying wait resolved.
		defer(1, "2026-11-22", "Waiting on publication");
		defer(2, "2026-11-23", "Publication is still pending");
		// Touching the Work or approving unrelated Work does not release it.
		sqlite.exec(
			`UPDATE work_items SET updated_at='${now}' WHERE id='deferred';
			INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision)
			VALUES('unrelated','o','Another task','accepted','${now}','r');
			INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,rationale,expires_at,created_at)
			VALUES('unrelated-approval','o','unrelated',1,'publication','publish','{}','system','tedix','tedi','fictional','Another approval','2026-11-30','${now}')`,
		);
		const projection = await listWorkItemReadinessProjection(db, {
			orgId: "o",
			observedAt: now,
		});
		expect(
			projection.data.find(({ workItem }) => workItem.id === "deferred")
				?.readiness,
		).toMatchObject({
			state: "not_before",
			reasons: [
				{ detail: expect.stringContaining("Waiting after two deferrals") },
			],
		});
		expect(await dispatched()).toEqual([]);
		expect((await preview()).rejection).toMatchObject({
			code: "evaluation_required",
			reason: expect.stringContaining("Publication is still pending"),
		});
		admission.run("pending-admission", now, now);
		await expect(startFromAdmission()).rejects.toThrow(
			"Attempt does not match the current admission specification",
		);
		sqlite.exec(
			`UPDATE work_items SET updated_at='${now}' WHERE id='dependency'`,
		);
		expect(await dispatched()).toEqual(["deferred"]);
		expect((await preview()).rejection).toBeUndefined();
		sqlite.exec(`UPDATE work_items SET updated_at=NULL WHERE id='dependency';
			INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,rationale,expires_at,created_at)
			VALUES('p','o','deferred',1,'publication','publish','{}','system','tedix','tedi','fictional','Review publication','2026-11-30','${now}')`);
		expect(await dispatched()).toEqual(["deferred"]);
		// A run after that change starts a fresh streak.
		defer(3, "2026-11-27", "Waiting on publication");
		const nextNow = "2026-11-27T01:06:00.000Z";
		expect((await readiness(nextNow)).reasons[0]?.detail).not.toContain(
			"Waiting after two deferrals",
		);
		expect(await dispatched(nextNow)).toEqual([]);
		sqlite.exec(
			`UPDATE work_items SET metadata=json_set(metadata,'$.decisionContinuation.at','${nextNow}') WHERE id='deferred'`,
		);
		expect(await dispatched(nextNow)).toEqual(["deferred"]);
		expect((await startFromAdmission(nextNow)).attempt.runtimeState).toBe(
			"running",
		);
	} finally {
		sqlite.close();
	}
});

it("settles a deploy blocker atomically and waits for the named Ship event", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	try {
		const db = createDbQueryClient(createD1Facade(sqlite));
		const startedAt = "2026-11-22T01:00:00.000Z";
		const settledAt = "2026-11-22T01:05:00.000Z";
		const observedAt = "2026-11-22T01:06:00.000Z";
		const commitSha = "a".repeat(40);
		const outcomeText = "Confirm the result in production";
		sqlite.exec(`
			INSERT INTO tedis(id,organization_id,name,slug) VALUES('agent','o','Executor','executor');
			INSERT INTO work_items(id,org_id,project_id,title,disposition,created_at,
				admission_spec_revision,work_class,purpose_exception_expires_at,dispatch_state,
				acceptance_contract)
			VALUES('deploy','o','area','Wait for Ship','accepted','${startedAt}','r',
				'maintenance','2026-12-30T00:00:00.000Z','ready',
				'{"version":1,"doneLooksLike":"${outcomeText}"}');
			INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,
				executor_type,executor_id,decision,decided_at,expires_at,created_at)
			VALUES('admission','o','deploy',1,'r','tedi','agent',
				'admitted','${startedAt}','2026-11-30','${startedAt}');
			INSERT INTO work_attempts(id,org_id,work_item_id,admission_id,attempt_number,runtime_state,
				executor_type,executor_id,started_at,heartbeat_at,expires_at,metadata)
			VALUES('attempt','o','deploy','admission',1,'running','tedi','agent','${startedAt}','${startedAt}','2026-11-30','{"lane":true,"dispatchVersion":1}');
		`);
		const request = {
			orgId: "o",
			workItemId: "deploy",
			attemptId: "attempt",
			executor: { type: "tedi" as const, id: "agent" },
			outcome: "cancelled" as const,
			settledAt,
			metadata: {
				laneResult: {
					outcome: "blocked",
					workItemId: "deploy",
					workVersion: 1,
					contractVersion: 1,
					outcomeText,
					blocked: { kind: "deploy", commitSha, surface: "api" },
				},
			},
		};
		await expect(
			settleWorkItemAttempt(db, {
				...request,
				metadata: {
					laneResult: { ...request.metadata.laneResult, workVersion: 2 },
				},
			}),
		).rejects.toThrow("does not match the admitted Work contract");
		await settleWorkItemAttempt(db, request);
		const listed = () => dispatchIds(db, { now: observedAt });
		const readiness = () =>
			deriveWorkItemReadiness(db, {
				orgId: "o",
				workItemId: "deploy",
				derivedAt: observedAt,
			});
		expect(await listed()).toEqual([]);
		expect((await readiness()).reasons[0]?.detail).toContain(commitSha);
		const event = {
			orgId: "o",
			projectId: "area",
			repository: "example/project",
			branch: "main",
			green: true,
			sha: commitSha,
			surface: "api",
			now: observedAt,
		};
		const laterSha = "b".repeat(40);
		for (const [label, unrelated] of [
			["failed deploy", { green: false }],
			["wrong surface", { surface: "os" }],
			["unproven commit", { sha: laterSha }],
		] as const) {
			await settleRecoveredRepositoryShipObservations(db, {
				...event,
				...unrelated,
			});
			expect(await listed(), label).toEqual([]);
		}
		// A deploy of a later main head releases the blocker once the caller
		// proves it contains the commit, in any project of the organization.
		await settleRecoveredRepositoryShipObservations(db, {
			...event,
			projectId: "other",
			sha: laterSha,
			liveCommits: [commitSha],
		});
		expect(await listed()).toEqual(["deploy"]);
		expect((await readiness()).ready).toBe(true);
	} finally {
		sqlite.close();
	}
});

it("keeps a Work blocker parked until the dependency finishes after the reporting run started", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	try {
		const db = createDbQueryClient(createD1Facade(sqlite));
		const startedAt = "2026-11-22T01:00:00.000Z";
		const now = "2026-11-22T02:00:00.000Z";
		sqlite.exec(`
			INSERT INTO work_items(id,org_id,title,disposition,admission_spec_revision,created_at,completed_at)
			VALUES('dependency','o','Dependency','completed','r','2026-11-21','2026-11-21');
			INSERT INTO work_items(id,org_id,title,disposition,admission_spec_revision,created_at,dispatch_state,metadata)
			VALUES('waiting','o','Dependent Work','accepted','r','${startedAt}','ready',
				'{"runBlock":{"kind":"work","workItemId":"dependency","startedAt":"${startedAt}","detail":"Waiting for Dependency","version":1}}');
		`);
		expect(await dispatchIds(db, { now })).toEqual([]);
		sqlite.exec(
			`UPDATE work_items SET completed_at='${now}' WHERE id='dependency'`,
		);
		expect(await dispatchIds(db, { now })).toEqual(["waiting"]);
	} finally {
		sqlite.close();
	}
});
