import { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { organizations } from "../../schema/organizations";
import { projects } from "../../schema/projects";
import {
	workAttemptMessages,
	workAttemptOutcomes,
	workAttemptSteps,
	workEvidence,
	workItemComments,
} from "../../schema/work-items";
import {
	workApprovalProposals,
	workCases,
	workInteractions,
	workInteractionResponses,
} from "../../schema/work-factory";
import {
	settleWorkItemAttempt,
	startWorkItemAttempt,
	sweepElapsedWorkAttempts,
} from "./attempts";
import { summarizeWorkAttemptOutcomes } from "./attempt-outcomes";

const NOW = "2026-10-01T12:00:00.000Z";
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
CREATE TABLE work_events (
 project_id TEXT, objective_id TEXT,
	sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, org_id TEXT NOT NULL,
	work_item_id TEXT NOT NULL, attempt_id TEXT, event_type TEXT NOT NULL, actor_type TEXT NOT NULL,
	actor_id TEXT NOT NULL, actor_session_id TEXT, payload TEXT NOT NULL DEFAULT '{}', occurred_at TEXT NOT NULL
);
`;

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(DDL);
	sqlite.exec(
		schemaDdl(
			organizations,
			workApprovalProposals,
			workCases,
			workInteractions,
			workInteractionResponses,
			workAttemptSteps,
			workAttemptMessages,
			workItemComments,
			workAttemptOutcomes,
		),
	);
	sqlite.exec(schemaDdl({ foreignKeys: false }, workEvidence, projects));
	sqlite.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org','Fixture','fixture'),('other','Other','other')",
	);
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite)) };
}

function seed(
	sqlite: DatabaseSync,
	id: string,
	options: {
		orgId?: string;
		workKind?: string;
		riskLevel?: string;
		projectId?: string;
		metadata?: string;
		admissions?: string[];
	} = {},
) {
	const orgId = options.orgId ?? "org";
	sqlite
		.prepare(
			`INSERT INTO work_items
			 (id,org_id,title,disposition,work_kind,risk_level,project_id,acceptance_contract,accountable_owner_type,accountable_owner_id,metadata,created_at,accepted_at,work_class,objective_id)
			 VALUES (?, ?, ?, 'accepted', ?, ?, ?, ?, 'system', 'test', ?, ?, ?, 'objective', 'objective')`,
		)
		.run(
			id,
			orgId,
			id,
			options.workKind ?? "coding",
			options.riskLevel ?? "medium",
			options.projectId ?? null,
			CONTRACT,
			options.metadata ?? "{}",
			NOW,
			NOW,
		);
	for (const admission of options.admissions ?? ["a1"]) {
		sqlite
			.prepare(
				`INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) VALUES (?, ?, ?, 1, 'test-revision', 'tedi', 'worker', 'admitted', ?, '2099-01-01T00:00:00.000Z', ?)`,
			)
			.run(`admission-${id}-${admission}`, orgId, id, NOW, NOW);
	}
}

function start(
	db: ReturnType<typeof createDbQueryClient>,
	workItemId: string,
	admission: string,
	startedAt: string,
) {
	return startWorkItemAttempt(db, {
		orgId: "org",
		workItemId,
		admissionId: `admission-${workItemId}-${admission}`,
		executor: { type: "tedi", id: "worker" },
		startedAt,
		expiresAt: "2099-01-01T00:00:00.000Z",
	});
}

describe("attempt outcome records", () => {
	it("settle writes one row with task features, settings, usage and result", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work", {
			workKind: "coding",
			riskLevel: "high",
			projectId: "project",
			metadata: JSON.stringify({
				size: "m",
				tags: ["ui", "api"],
				complexity: "hard",
				routingRisk: "high",
				labelReason: "Requires changes to payment permissions.",
			}),
		});
		const started = await start(db, "work", "a1", NOW);
		const settled = await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			attemptId: started.attempt.id,
			executor: { type: "tedi", id: "worker" },
			outcome: "succeeded",
			costMicros: 400_000,
			settledAt: "2026-10-01T13:00:00.000Z",
			metadata: {
				dispatchVersion: 3,
				routing: {
					executor: "devin",
					configuredModel: "model-pinned",
					effort: "high",
					clef: { model: "model-pinned" },
				},
				runnerMetrics: {
					harness: "devin",
					modelId: "model-served",
					tokensIn: 1200,
					tokensOut: 340,
					usage: { input: 1200, cached: 250, output: 340, reasoning: 50 },
					costBasis: "metered_rate",
					estimatedCostUsd: 0.5,
					rateVersionIds: ["rate-1"],
				},
				runnerTelemetry: {
					executor: "devin",
					model: "model-telemetry",
					reasoningEffort: "low",
					tools: { read_file: 6, run_command: 2 },
					usageSamples: [
						{
							model: "model-served",
							input: 1200,
							cached: 250,
							output: 340,
							reasoning: 50,
							cacheWrite: 120,
						},
					],
				},
			},
		});
		expect(settled.attempt.outcome).toBe("succeeded");
		const rows = await db
			.select()
			.from(workAttemptOutcomes)
			.where(eq(workAttemptOutcomes.attemptId, started.attempt.id));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			orgId: "org",
			workItemId: "work",
			attemptId: started.attempt.id,
			admissionId: "admission-work-a1",
			attemptNumber: 1,
			workKind: "coding",
			riskLevel: "high",
			projectId: "project",
			size: "m",
			tags: ["ui", "api"],
			workItemVersion: 3,
			executorType: "tedi",
			executorId: "worker",
			tool: "devin",
			model: "model-served",
			effort: "high",
			decider: "clef",
			tokensIn: 1200,
			tokensOut: 340,
			costMicros: 400_000,
			estimatedCostUsd: 0.5,
			startedAt: NOW,
			finishedAt: "2026-10-01T13:00:00.000Z",
			wallTimeMs: 3_600_000,
			outcome: "succeeded",
			reworkedAt: null,
		});
		expect(rows[0]?.metadata).toMatchObject({
			routing: { executor: "devin" },
			costBasis: "metered_rate",
			usage: { input: 1200, cached: 250, output: 340, reasoning: 50 },
			cachedTokens: 250,
			reasoningTokens: 50,
			cacheWriteTokens: 120,
			tools: { read_file: 6, run_command: 2 },
			workLabels: {
				complexity: "hard",
				risk: "high",
				reason: "Requires changes to payment permissions.",
				priority: "normal",
			},
		});
		expect(settled.attempt.metadata.runnerMetrics).toMatchObject({
			reportedCostUsd: 0.4,
			usage: { input: 1200, cached: 250, output: 340, reasoning: 50 },
			cachedTokens: 250,
			reasoningTokens: 50,
			cacheWriteTokens: 120,
			tools: { read_file: 6, run_command: 2 },
		});
		sqlite.close();
	});

	it("a later admitted Attempt stamps reworked on the item's earlier rows", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work", { admissions: ["a1", "a2"] });
		seed(sqlite, "other-work");
		const first = await start(db, "work", "a1", NOW);
		await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			attemptId: first.attempt.id,
			executor: { type: "tedi", id: "worker" },
			outcome: "failed",
			settledAt: "2026-10-01T13:00:00.000Z",
		});
		const second = await start(db, "work", "a2", "2026-10-01T14:00:00.000Z");
		const rows = await db
			.select()
			.from(workAttemptOutcomes)
			.where(eq(workAttemptOutcomes.orgId, "org"));
		expect(rows).toHaveLength(1);
		expect(rows[0]?.reworkedAt).toBe("2026-10-01T14:00:00.000Z");
		await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			attemptId: second.attempt.id,
			executor: { type: "tedi", id: "worker" },
			outcome: "succeeded",
			settledAt: "2026-10-01T15:00:00.000Z",
		});
		const settled = await db
			.select()
			.from(workAttemptOutcomes)
			.where(eq(workAttemptOutcomes.orgId, "org"));
		expect(settled).toHaveLength(2);
		expect(
			settled.find((row) => row.attemptId === second.attempt.id)?.reworkedAt,
		).toBeNull();
		sqlite.close();
	});

	it("the expiry sweep writes an expired row carrying committed spend", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work", { admissions: ["a1"] });
		sqlite.exec(`INSERT INTO work_attempts
			(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata)
			VALUES ('attempt-old','admission-work-a1','work','org','tedi','worker','running',1,'2026-10-01T10:00:00.000Z','2026-10-01T10:30:00.000Z','2026-10-01T11:00:00.000Z','{}');
		INSERT INTO work_budget_reservations
			(id,org_id,admission_id,work_item_id,envelope_id,envelope_version,amount_micros,consumed_micros,state,reserved_at,expires_at)
			VALUES ('budget-1','org','admission-work-a1','work','envelope',1,2000000,1200,'active','2026-10-01T10:00:00.000Z','2026-10-01T11:00:00.000Z');`);
		const swept = await sweepElapsedWorkAttempts(db, {
			now: "2026-10-01T12:00:00.000Z",
		});
		expect(swept.expired).toBe(1);
		const rows = await db.select().from(workAttemptOutcomes);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			attemptId: "attempt-old",
			outcome: "expired",
			finishedAt: "2026-10-01T12:00:00.000Z",
			costMicros: 1200,
			wallTimeMs: 7_200_000,
			tool: "tedi",
		});
		sqlite.close();
	});

	it("summarizes win rate, cost and time per kind x (tool, model, effort)", async () => {
		const { sqlite, db } = fixture();
		sqlite.exec(`INSERT INTO work_items (id,org_id,title,created_at) VALUES
			('w1','org','w1','${NOW}'),('w2','org','w2','${NOW}'),('w3','org','w3','${NOW}'),('w4','other','w4','${NOW}');
		INSERT INTO work_attempts (id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at) VALUES
			('a1','w1','org','tedi','w','finished',1,'${NOW}','${NOW}'),
			('a2','w1','org','tedi','w','finished',2,'${NOW}','${NOW}'),
			('a3','w2','org','tedi','w','failed',1,'${NOW}','${NOW}'),
			('a4','w3','org','tedi','w','finished',1,'${NOW}','${NOW}'),
			('a5','w4','other','tedi','w','finished',1,'${NOW}','${NOW}');
		UPDATE work_attempts SET metadata = '{"agentTurnStarted":false}' WHERE id = 'a3';
		INSERT INTO work_attempt_outcomes
			(id,org_id,work_item_id,attempt_id,attempt_number,work_kind,risk_level,executor_type,executor_id,tool,model,effort,decider,cost_micros,tokens_in,tokens_out,started_at,finished_at,wall_time_ms,outcome,reworked_at)
			VALUES
			('r1','org','w1','a1',1,'coding','low','tedi','w','devin','m1','high','clef',1000000,10,5,'2026-10-01T10:00:00.000Z','2026-10-01T11:00:00.000Z',3600000,'succeeded','2026-10-01T12:00:00.000Z'),
			('r2','org','w1','a2',2,'coding','low','tedi','w','devin','m1','high','clef',2000000,20,8,'2026-10-01T12:00:00.000Z','2026-10-01T13:00:00.000Z',1800000,'succeeded',NULL),
			('r3','org','w2','a3',1,'coding','low','tedi','w','devin','m1','high','rules',3000000,30,9,'2026-10-01T12:00:00.000Z','2026-10-01T13:00:00.000Z',600000,'failed',NULL),
			('r4','org','w3','a4',1,'research','low','tedi','w','codex','m2',NULL,NULL,NULL,NULL,NULL,'2026-10-01T12:00:00.000Z','2026-10-01T13:00:00.000Z',300000,'landed_unverified',NULL),
			('r5','other','w4','a5',1,'coding','low','tedi','w','devin','m1','high','rules',9000000,90,9,'2026-10-01T12:00:00.000Z','2026-10-01T13:00:00.000Z',600000,'succeeded',NULL);
		INSERT INTO work_interactions
			(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,created_at,resolved_at)
			VALUES
			('q1','org','w1','question','resolved','Test','Test','tedi','w','user','2026-10-01T10:55:00.000Z','2026-10-01T11:05:00.000Z'),
			('q2','org','w1','input','resolved','Test','Test','tedi','w','user','2026-10-01T12:05:00.000Z','2026-10-01T12:10:00.000Z'),
			('q3','org','w1','question','resolved','Test','Test','tedi','w','user','2026-10-01T11:00:00.000Z','2026-10-01T11:05:00.000Z'),
			('q4','org','w1','question','open','Test','Test','tedi','w','user','2026-10-01T12:02:00.000Z',NULL);`);
		const summary = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			includeReportMetrics: true,
		});
		expect(summary.rows).toHaveLength(2);
		const coding = summary.rows.find((row) => row.workKind === "coding")!;
		expect(coding).toMatchObject({
			tool: "devin",
			model: "m1",
			effort: "high",
			attempts: 3,
			succeeded: 2,
			failed: 1,
			reworked: 1,
			decidedByClef: 2,
			decidedByRules: 1,
			decidedByExplore: 0,
			tokensIn: 60,
			tokensOut: 22,
			costMicros: 6_000_000,
			successRate: 2 / 3,
			landedRate: 2 / 3,
			reworkRate: 1 / 3,
			costPerSuccessMicros: 1_500_000,
			timePerSuccessMs: 2_700_000,
			roundsPerSuccess: 1.5,
			pricedAttempts: 3,
			personWaitSamples: 2,
			averagePersonWaitSeconds: 450,
		});
		const research = summary.rows.find((row) => row.workKind === "research")!;
		expect(research).toMatchObject({
			attempts: 1,
			succeeded: 0,
			landedUnverified: 1,
			successRate: 0,
			landedRate: 1,
			costPerSuccessMicros: null,
			timePerSuccessMs: null,
			roundsPerSuccess: null,
			pricedAttempts: 0,
			personWaitSamples: 0,
			averagePersonWaitSeconds: null,
		});
		const filtered = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			workKind: "research",
		});
		expect(filtered.rows.map((row) => row.workKind)).toEqual(["research"]);
		const withoutInfrastructure = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			workKind: "coding",
			excludeInfrastructure: true,
		});
		expect(withoutInfrastructure.rows).toMatchObject([
			{ attempts: 2, succeeded: 2, failed: 0, successRate: 1 },
		]);
		sqlite.close();
	});

	it("filters by tool, task shape, start window, policy revision and headroom", async () => {
		const { sqlite, db } = fixture();
		sqlite.exec(`INSERT INTO work_items (id,org_id,title,created_at) VALUES
			('w1','org','w1','${NOW}'),('w2','org','w2','${NOW}');
		INSERT INTO work_attempts (id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at) VALUES
			('a1','w1','org','tedi','w','finished',1,'2026-10-01T10:00:00.000Z','${NOW}'),
			('a2','w1','org','tedi','w','finished',2,'2026-10-02T10:00:00.000Z','${NOW}'),
			('a3','w2','org','tedi','w','finished',1,'2026-10-02T10:00:00.000Z','${NOW}'),
			('a4','w2','org','tedi','w','finished',2,'2026-10-02T10:00:00.000Z','${NOW}');
		INSERT INTO work_attempt_outcomes
			(id,org_id,work_item_id,attempt_id,attempt_number,work_kind,risk_level,size,executor_type,executor_id,tool,model,effort,started_at,finished_at,wall_time_ms,outcome,metadata)
			VALUES
			('r1','org','w1','a1',1,'coding','low','m','tedi','w','devin','m1','high','2026-10-01T10:00:00.000Z','2026-10-01T11:00:00.000Z',3600000,'succeeded','{"routing":{"policyRevision":7,"headroom":15}}'),
			('r2','org','w1','a2',2,'coding','low','m','tedi','w','devin','m1','high','2026-10-02T10:00:00.000Z','2026-10-02T11:00:00.000Z',3600000,'succeeded','{"routing":{"policyRevision":8,"headroom":30}}'),
			('r3','org','w2','a3',1,'coding','low','m','tedi','w','codex','m2','low','2026-10-02T10:00:00.000Z','2026-10-02T11:00:00.000Z',3600000,'failed','{"routing":{"policyRevision":7,"headroom":5}}'),
			('r4','org','w2','a4',2,'research','high','l','tedi','w','devin','m1','high','2026-10-02T10:00:00.000Z','2026-10-02T11:00:00.000Z',3600000,'succeeded','{"routing":{"policyRevision":7}}');`);
		const tools = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			tools: ["devin"],
		});
		expect(tools.rows).toHaveLength(2);
		expect(tools.rows.map((row) => [row.tool, row.attempts])).toEqual([
			["devin", 2],
			["devin", 1],
		]);
		const shaped = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			riskLevel: "low",
			size: "m",
		});
		expect(shaped.rows.map((row) => [row.tool, row.attempts])).toEqual([
			["devin", 2],
			["codex", 1],
		]);
		const window = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			startedSince: "2026-10-02T00:00:00.000Z",
		});
		expect(window.rows.reduce((sum, row) => sum + row.attempts, 0)).toBe(3);
		const revision = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			policyRevision: 7,
		});
		expect(revision.rows.reduce((sum, row) => sum + row.attempts, 0)).toBe(3);
		const lowHeadroom = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			headroomAtMost: 20,
		});
		expect(lowHeadroom.rows.reduce((sum, row) => sum + row.attempts, 0)).toBe(
			2,
		);
		const highHeadroom = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			headroomAbove: 20,
		});
		expect(highHeadroom.rows.map((row) => [row.tool, row.attempts])).toEqual([
			["devin", 1],
		]);
		const combined = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			policyRevision: 7,
			headroomAtMost: 20,
		});
		expect(combined.rows.map((row) => [row.tool, row.attempts])).toEqual([
			["codex", 1],
			["devin", 1],
		]);
		sqlite.close();
	});
});
