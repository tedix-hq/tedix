import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { countSkillUsagesLast24h } from "./flywheel/pulse";
import { SKILL_DEMOTION_CONSECUTIVE_FAILURES } from "./skill-lifecycle";
import {
	recordSkillRunOutcome,
	recordSkillUsageEvent,
	type RecordSkillUsageEventInput,
} from "./skill-usage";

const scheduledSkill =
	'---\nname: nightly\ncapabilities:\n  schedule:\n    cron: "0 2 * * *"\n---\n# Skill';

function fixture(options?: { onPrepare?: (query: string) => void }) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`
        CREATE TABLE tedis (id TEXT PRIMARY KEY, organization_id TEXT, policy_pack_id TEXT);
        CREATE TABLE policy_packs (id TEXT PRIMARY KEY, organization_id TEXT, definition TEXT);
        INSERT INTO tedis VALUES ('tedi-1', 'org-1', 'policy-1');
        INSERT INTO policy_packs VALUES ('policy-1', 'org-1', '{"paceLayerPolicy":{"differentiation":{"evalRequired":false},"record":{"evalRequired":false}}}');
        CREATE TABLE skill_run_artifacts (id TEXT PRIMARY KEY, run_id TEXT, path TEXT, outcome TEXT, attempt INTEGER NOT NULL DEFAULT 1);
		CREATE TABLE skill_entries (
			id TEXT PRIMARY KEY NOT NULL,
			organization_id TEXT NOT NULL,
			tedi_id TEXT,
			domain_id TEXT,
			title TEXT NOT NULL,
			slug TEXT,
			folder_path TEXT,
			description TEXT,
			content TEXT NOT NULL,
			files TEXT,
			input_schema TEXT,
			success_count INTEGER NOT NULL DEFAULT 0,
			failure_count INTEGER NOT NULL DEFAULT 0,
			last_used_at TEXT,
			avg_duration_ms INTEGER,
			revision INTEGER NOT NULL DEFAULT 1,
			revision_reasoning TEXT,
			supersedes_id TEXT,
			source_skill_id TEXT,
			source_revision INTEGER, improvement_adoption TEXT,
			visibility TEXT NOT NULL DEFAULT 'private',
			agent_skills_format TEXT,
			r2_path TEXT,
			app_id TEXT,
			tool_ids TEXT,
			mcp_app_bindings TEXT,
			summary TEXT,
			tags TEXT,
			audience TEXT,
			preconditions TEXT,
			lifecycle_state TEXT DEFAULT 'draft', archived_from TEXT,
			review_flagged_at TEXT,
			review_flag_reason TEXT,
			pace_layer TEXT NOT NULL DEFAULT 'innovation',
			proposed_by_tedi_id TEXT,
			created_at TEXT DEFAULT CURRENT_TIMESTAMP,
			updated_at TEXT DEFAULT CURRENT_TIMESTAMP
		);
		CREATE TABLE skill_runs (
			id TEXT PRIMARY KEY NOT NULL,
			organization_id TEXT NOT NULL,
			skill_id TEXT NOT NULL,
			tedi_id TEXT NOT NULL,
			workflow_instance_id TEXT NOT NULL UNIQUE,
			execution_epoch INTEGER NOT NULL DEFAULT 0,
			restart_requested_at TEXT,
			restart_command_id TEXT,
			workflow_retired_at TEXT,
			runtime_environment TEXT,
			last_reconciled_at TEXT,
			status TEXT NOT NULL DEFAULT 'queued',
			params TEXT,
			result TEXT,
			error TEXT,
			resource_access_envelope TEXT,
			capability_manifest TEXT,
			cost_summary TEXT,
			workflow_source TEXT,
		workflow_source_hash TEXT,
			skill_doc TEXT,
			skill_revision INTEGER,
			skill_slug TEXT,
			started_at TEXT DEFAULT CURRENT_TIMESTAMP,
			completed_at TEXT,
			paused_at TEXT,
			created_by TEXT,
			certification INTEGER DEFAULT 0,
			work_item_id TEXT,
			origin_tedi_run_id TEXT,
			sensitive_data_latch TEXT
		);
		CREATE TABLE skill_usage_events (
			id TEXT PRIMARY KEY NOT NULL,
			organization_id TEXT NOT NULL,
			tedi_id TEXT,
			skill_id TEXT NOT NULL,
			run_id TEXT NOT NULL,
			execution_epoch INTEGER NOT NULL DEFAULT 0,
			source TEXT NOT NULL,
			outcome TEXT NOT NULL,
			error TEXT,
			started_at TEXT,
			finished_at TEXT,
			duration_ms INTEGER,
			created_at TEXT DEFAULT CURRENT_TIMESTAMP
		);
		CREATE UNIQUE INDEX uniq_skill_usage_events_run
			ON skill_usage_events (run_id, execution_epoch);
		CREATE TABLE skill_schedules (
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			skill_id TEXT NOT NULL,
			tedi_id TEXT NOT NULL,
			cron TEXT NOT NULL,
			params TEXT NOT NULL,
			enabled INTEGER NOT NULL,
			next_fire_at TEXT NOT NULL,
			last_fire_at TEXT,
			last_run_id TEXT,
			last_error TEXT,
			last_budget_blocked_at TEXT,
			last_budget_blocked_reason TEXT,
			last_budget_reset_at TEXT,
			last_budget_admission_class TEXT,
			created_at TEXT,
			updated_at TEXT
		);
		CREATE UNIQUE INDEX uniq_skill_schedules_skill ON skill_schedules (skill_id);
	`);

	const insertSkill = (row: {
		id: string;
		lifecycleState?: string;
		content?: string;
	}) => {
		sqlite
			.prepare(
				`INSERT INTO skill_entries (
					id, organization_id, tedi_id, title, slug, content, lifecycle_state
				) VALUES (?, 'org-1', 'tedi-1', 'Deploy reconciler', ?, ?, ?)`,
			)
			.run(
				row.id,
				`slug-${row.id}`,
				row.content ?? "# Skill",
				row.lifecycleState ?? "active",
			);
	};

	const insertRun = (row: {
		id: string;
		skillId: string;
		status: string;
		error?: string | null;
		executionEpoch?: number;
		restartRequestedAt?: string;
	}) => {
		sqlite
			.prepare(
				`INSERT INTO skill_runs (
					id, organization_id, skill_id, tedi_id, workflow_instance_id,
					execution_epoch, restart_requested_at, status, error, workflow_source, skill_doc,
					skill_revision, skill_slug, started_at, completed_at
				) VALUES (?, 'org-1', ?, 'tedi-1', ?, ?, ?, ?, ?, 'export default {}', '# Skill', 1, 'slug',
					'2026-07-16T00:00:00.000Z', '2026-07-16T00:05:00.000Z')`,
			)
			.run(
				row.id,
				row.skillId,
				`workflow-${row.id}`,
				row.executionEpoch ?? 0,
				row.restartRequestedAt ?? null,
				row.status,
				row.error ?? null,
			);
	};

	const skillRow = (id: string) =>
		sqlite
			.prepare(
				`SELECT success_count as successCount, failure_count as failureCount,
					last_used_at as lastUsedAt, avg_duration_ms as avgDurationMs,
					lifecycle_state as lifecycleState,
					review_flagged_at as reviewFlaggedAt,
					review_flag_reason as reviewFlagReason,
					pace_layer as paceLayer
				 FROM skill_entries WHERE id = ?`,
			)
			.get(id) as {
			successCount: number;
			failureCount: number;
			lastUsedAt: string | null;
			avgDurationMs: number | null;
			lifecycleState: string;
			reviewFlaggedAt: string | null;
			reviewFlagReason: string | null;
			paceLayer: string | null;
		};

	const usageEvents = (skillId: string) =>
		sqlite
			.prepare(
				`SELECT run_id as runId, execution_epoch as executionEpoch, source,
					outcome, error, organization_id as organizationId, tedi_id as tediId
				 FROM skill_usage_events
				 WHERE skill_id = ?
				 ORDER BY execution_epoch, run_id`,
			)
			.all(skillId);

	const db = createDbClient(createD1Facade(sqlite, options));
	const reportUsage = (
		input: Pick<RecordSkillUsageEventInput, "skillId" | "success"> &
			Partial<RecordSkillUsageEventInput>,
	) =>
		recordSkillUsageEvent(db, {
			organizationId: "org-1",
			tediId: "tedi-1",
			source: "direct",
			...input,
		});

	return {
		db,
		insertSkill,
		insertRun,
		skillRow,
		usageEvents,
		reportUsage,
		sqlite,
	};
}

describe("recordSkillRunOutcome", () => {
	it("stamps a successful workflow run and increments successCount once", async () => {
		const { db, insertSkill, insertRun, skillRow, usageEvents } = fixture();
		insertSkill({ id: "skill-1", lifecycleState: "draft" });
		insertRun({ id: "run-1", skillId: "skill-1", status: "completed" });

		await recordSkillRunOutcome(db, "run-1");
		expect(await recordSkillRunOutcome(db, "run-1")).toMatchObject({
			recorded: false,
			reason: "duplicate",
		});
		const skill = skillRow("skill-1");
		expect(skill).toMatchObject({
			successCount: 1,
			failureCount: 0,
			lifecycleState: "active",
			paceLayer: "differentiation",
			avgDurationMs: 300_000,
		});
		expect(skill.lastUsedAt).toBeTruthy();
		expect(usageEvents("skill-1")).toMatchObject([
			{
				runId: "run-1",
				source: "workflow_run",
				outcome: "success",
				organizationId: "org-1",
				tediId: "tedi-1",
			},
		]);
	});

	it("starts the declared schedule for the canonical skill only", async () => {
		const { db, insertSkill, insertRun, skillRow, sqlite } = fixture();
		insertSkill({
			id: "skill-1",
			lifecycleState: "draft",
			content: scheduledSkill,
		});
		insertSkill({
			id: "proposal",
			lifecycleState: "draft",
			content: scheduledSkill,
		});
		sqlite.exec(
			`UPDATE skill_entries SET tags = '["workflow-improvement"]', source_skill_id = 'skill-1' WHERE id = 'proposal'`,
		);
		insertRun({ id: "proposal-run", skillId: "proposal", status: "completed" });
		await recordSkillRunOutcome(db, "proposal-run");
		expect(skillRow("proposal").lifecycleState).toBe("active");
		insertRun({ id: "run-1", skillId: "skill-1", status: "completed" });
		await recordSkillRunOutcome(db, "run-1");
		const schedules = sqlite
			.prepare(
				"SELECT skill_id as skillId, tedi_id as tediId, cron, enabled FROM skill_schedules",
			)
			.all();
		expect(schedules).toEqual([
			{ skillId: "skill-1", tediId: "tedi-1", cron: "0 2 * * *", enabled: 1 },
		]);
	});

	it("skips admission-marker failures (workflow never executed) and non-terminal runs", async () => {
		const { db, insertSkill, insertRun, skillRow, usageEvents } = fixture();
		insertSkill({ id: "skill-1" });
		insertRun({
			id: "run-admission",
			skillId: "skill-1",
			status: "failed",
			error: "WORKFLOW_ADMISSION_CREATE_FAILED: engine rejected create",
		});
		insertRun({ id: "run-live", skillId: "skill-1", status: "running" });
		insertRun({ id: "run-canceled", skillId: "skill-1", status: "canceled" });

		expect(await recordSkillRunOutcome(db, "run-admission")).toBeNull();
		expect(await recordSkillRunOutcome(db, "run-live")).toBeNull();
		expect(await recordSkillRunOutcome(db, "run-canceled")).toBeNull();
		expect(await recordSkillRunOutcome(db, "run-missing")).toBeNull();
		expect(skillRow("skill-1")).toMatchObject({
			successCount: 0,
			failureCount: 0,
		});
		expect(usageEvents("skill-1")).toHaveLength(0);
	});

	it("leaves the new epoch unclaimed until a pending restart completes", async () => {
		const { db, insertSkill, insertRun, skillRow, sqlite, usageEvents } =
			fixture();
		insertSkill({ id: "skill-1" });
		// The restart has reserved epoch 1, but terminal fields still describe epoch 0.
		insertRun({
			id: "run-race",
			skillId: "skill-1",
			status: "failed",
			error: "boom",
			executionEpoch: 1,
			restartRequestedAt: "2026-07-16T00:06:00.000Z",
		});
		expect(await recordSkillRunOutcome(db, "run-race")).toBeNull();
		await recordSkillRunOutcome(db, "run-race", {
			expected: { status: "failed", executionEpoch: 0 },
		});
		sqlite
			.prepare(
				`UPDATE skill_runs
				    SET status = 'completed', error = NULL, restart_requested_at = NULL
				  WHERE id = 'run-race'`,
			)
			.run();
		await recordSkillRunOutcome(db, "run-race");
		expect(usageEvents("skill-1")).toMatchObject([
			{
				runId: "run-race",
				executionEpoch: 0,
				outcome: "failure",
				error: "boom",
			},
			{ runId: "run-race", executionEpoch: 1, outcome: "success" },
		]);
		expect(skillRow("skill-1")).toMatchObject({
			successCount: 1,
			failureCount: 1,
		});
	});
});

describe("recordSkillUsageEvent", () => {
	it("averages direct timings and keeps raw chat IDs without activating a draft", async () => {
		const { insertSkill, reportUsage, skillRow, usageEvents } = fixture();
		insertSkill({ id: "skill-draft", lifecycleState: "draft" });

		await reportUsage({
			skillId: "skill-draft",
			success: true,
			durationMs: 1200,
		});
		await reportUsage({
			skillId: "skill-draft",
			success: true,
			durationMs: 800,
			runId: "tedi-1:chat:99",
		});
		expect(skillRow("skill-draft")).toMatchObject({
			successCount: 2,
			lifecycleState: "draft",
			avgDurationMs: 1000,
		});
		// The retrieved-to-used metric joins on the original chat ID.
		expect(usageEvents("skill-draft")).toContainEqual(
			expect.objectContaining({ runId: "tedi-1:chat:99", source: "direct" }),
		);
	});

	it("keeps a crystallized source skill flagged for review through a muscle-memory failure streak", async () => {
		const { insertSkill, reportUsage, skillRow } = fixture();
		insertSkill({ id: "skill-src", lifecycleState: "crystallized" });

		const fail = () =>
			reportUsage({
				skillId: "skill-src",
				source: "muscle_memory",
				success: false,
				error: "sandbox threw",
			});
		await fail();
		const first = skillRow("skill-src");
		expect(first.reviewFlaggedAt).toBeTruthy();
		expect(first.reviewFlagReason).toContain("sandbox threw");
		for (
			let failure = 1;
			failure < SKILL_DEMOTION_CONSECUTIVE_FAILURES;
			failure++
		) {
			await fail();
		}
		expect(skillRow("skill-src")).toMatchObject({
			failureCount: SKILL_DEMOTION_CONSECUTIVE_FAILURES,
			lifecycleState: "crystallized",
			reviewFlaggedAt: first.reviewFlaggedAt,
		});
	});

	it("promotes active → proven on the fifth verified success, excluding direct reports", async () => {
		const { db, insertSkill, insertRun, reportUsage, skillRow } = fixture();
		insertSkill({ id: "skill-1" });
		const verify = async (id: string) => {
			insertRun({ id, skillId: "skill-1", status: "completed" });
			await recordSkillRunOutcome(db, id);
		};
		await reportUsage({ skillId: "skill-1", success: true });
		for (let run = 1; run <= 4; run++) {
			await verify(`verified-${run}`);
		}
		expect(skillRow("skill-1")).toMatchObject({
			successCount: 5,
			lifecycleState: "active",
		});
		await verify("verified-5");
		expect(skillRow("skill-1").lifecycleState).toBe("proven");
	});

	it("demotes proven to active but never disables an active skill after failures", async () => {
		const { insertSkill, reportUsage, skillRow } = fixture();
		insertSkill({ id: "skill-1", lifecycleState: "proven" });
		const fail = () => reportUsage({ skillId: "skill-1", success: false });
		for (let i = 0; i < 3; i++) {
			await fail();
		}
		expect(skillRow("skill-1").lifecycleState).toBe("active");
		await fail();
		expect(skillRow("skill-1").lifecycleState).toBe("active");
	});

	it("does not flag a skill for review over platform failures, only its own", async () => {
		const { insertSkill, reportUsage, skillRow } = fixture();
		insertSkill({ id: "skill-1" });
		const fail = (error: string) =>
			reportUsage({ skillId: "skill-1", success: false, error });
		const platformErrors = [
			"Error: WorkflowToolsRefused: WORKFLOW_TOOLS_REFUSED: a tool capability in step gather was wholly refused",
			"D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window",
			"SERVICE_UNAVAILABLE: Database temporarily unavailable; retry shortly",
		];
		for (const error of platformErrors) {
			await fail(error);
		}
		expect(skillRow("skill-1")).toMatchObject({
			failureCount: 3,
			reviewFlaggedAt: null,
		});

		await fail("boom");
		await fail("boom");
		expect(skillRow("skill-1").reviewFlaggedAt).toBeNull();
		await fail("boom");
		expect(skillRow("skill-1").reviewFlaggedAt).toBeTruthy();
	});

	it("reserves the workflow run ID for the canonical failure stamp", async () => {
		const { db, insertSkill, insertRun, reportUsage, skillRow, usageEvents } =
			fixture();
		insertSkill({ id: "skill-1" });
		insertRun({
			id: "run-shared",
			skillId: "skill-1",
			status: "failed",
			error: "step deploy_verify exhausted retries",
		});

		for (const source of ["direct", "muscle_memory"] as const) {
			expect(
				await reportUsage({
					skillId: "skill-1",
					source,
					success: true,
					runId: "run-shared",
				}),
			).toMatchObject({ recorded: false, reason: "run_reserved" });
		}
		await recordSkillRunOutcome(db, "run-shared");
		expect(usageEvents("skill-1")).toMatchObject([
			{
				runId: "run-shared",
				source: "workflow_run",
				outcome: "failure",
				error: "step deploy_verify exhausted retries",
			},
		]);
		expect(skillRow("skill-1")).toMatchObject({
			successCount: 0,
			failureCount: 1,
		});
	});

	it("does not resurrect a concurrently archived skill (lifecycle patch is CAS-guarded)", async () => {
		let armed = true;
		let sqliteRef: DatabaseSync | null = null;
		const { db, insertSkill, insertRun, skillRow, sqlite } = fixture({
			onPrepare: (query) => {
				// Fire once, on the promotion-signals read that runs BETWEEN the
				// counter-update read of lifecycle_state and the lifecycle patch
				// write — the RMW window a concurrent archive can land in.
				if (
					armed &&
					sqliteRef &&
					/^\s*select/i.test(query) &&
					query.includes("skill_usage_events")
				) {
					armed = false;
					sqliteRef
						.prepare(
							`UPDATE skill_entries SET lifecycle_state = 'archived' WHERE id = 'skill-arc'`,
						)
						.run();
				}
			},
		});
		sqliteRef = sqlite;
		insertSkill({ id: "skill-arc", lifecycleState: "draft" });
		insertRun({ id: "run-arc", skillId: "skill-arc", status: "completed" });

		// Without the guard this canonical success would compute draft → active
		// from the pre-archive read and resurrect the archived skill.
		const result = await recordSkillRunOutcome(db, "run-arc");
		expect(result).toMatchObject({ recorded: true, outcome: "success" });
		expect(skillRow("skill-arc").lifecycleState).toBe("archived");
	});

	it("rejects attempts to self-label telemetry as canonical workflow evidence", async () => {
		const { insertSkill, reportUsage } = fixture();
		insertSkill({ id: "skill-1", lifecycleState: "draft" });
		await expect(
			reportUsage({
				skillId: "skill-1",
				source: "workflow_run",
				success: true,
				runId: "unresolved-run",
			}),
		).rejects.toThrow("recordSkillRunOutcome");
	});

	it("a direct success cannot reset failures, but a canonical workflow success can", async () => {
		const { db, insertSkill, insertRun, reportUsage, skillRow } = fixture();
		const fail = (skillId: string) => reportUsage({ skillId, success: false });
		for (const skillId of ["self-reported", "verified"]) {
			insertSkill({ id: skillId });
			await fail(skillId);
			await fail(skillId);
		}
		await reportUsage({ skillId: "self-reported", success: true });
		await fail("self-reported");
		expect(skillRow("self-reported").reviewFlaggedAt).toBeTruthy();

		insertRun({
			id: "verified-recovery",
			skillId: "verified",
			status: "completed",
		});
		await recordSkillRunOutcome(db, "verified-recovery");
		await fail("verified");
		expect(skillRow("verified").reviewFlaggedAt).toBeNull();
	});

	it("returns skill_not_found instead of throwing for unknown or cross-org skills", async () => {
		const { insertSkill, reportUsage, skillRow, sqlite } = fixture();
		insertSkill({ id: "skill-1" });
		for (const target of [
			{ skillId: "missing" },
			{ skillId: "skill-1", organizationId: "org-2" },
		]) {
			expect(await reportUsage({ ...target, success: true })).toMatchObject({
				recorded: false,
				reason: "skill_not_found",
			});
		}
		expect(skillRow("skill-1").successCount).toBe(0);
		expect(sqlite.prepare("SELECT id FROM skill_usage_events").all()).toEqual(
			[],
		);
	});
});

describe("countSkillUsagesLast24h", () => {
	it("counts both outcomes only inside the tenant, tedi, and time window", async () => {
		const { db, sqlite } = fixture();
		sqlite.exec(`
			INSERT INTO skill_usage_events
				(id, run_id, skill_id, source, organization_id, tedi_id, outcome, created_at)
			VALUES
				('ok', 'ok', 'skill-1', 'direct', 'org-1', 'tedi-1', 'success', '2026-07-16T01:00:00.000Z'),
				('bad', 'bad', 'skill-1', 'direct', 'org-1', 'tedi-1', 'failure', '2026-07-16T01:00:00.000Z'),
				('old', 'old', 'skill-1', 'direct', 'org-1', 'tedi-1', 'success', '2026-07-15T23:00:00.000Z'),
				('other-org', 'other-org', 'skill-2', 'direct', 'org-2', 'tedi-1', 'success', '2026-07-16T01:00:00.000Z'),
				('other-tedi', 'other-tedi', 'skill-1', 'direct', 'org-1', 'tedi-2', 'success', '2026-07-16T01:00:00.000Z')
		`);
		const rows = await countSkillUsagesLast24h(
			db,
			{ tediId: "tedi-1", orgId: "org-1" },
			"2026-07-16T00:00:00.000Z",
		);
		expect(rows).toEqual([{ cnt: 2 }]);
	});
});

describe("automatic pace-layer eval gating", () => {
	it("records usage but only activates and schedules a certified current revision", async () => {
		const { db, sqlite, insertSkill, insertRun, skillRow } = fixture();
		insertSkill({
			id: "candidate",
			lifecycleState: "draft",
			content: scheduledSkill,
		});
		sqlite.exec(
			`UPDATE policy_packs SET definition = '{"paceLayerPolicy":{"differentiation":{"evalRequired":true}}}'`,
		);
		insertRun({ id: "uncertified", skillId: "candidate", status: "completed" });
		await recordSkillRunOutcome(db, "uncertified");
		expect(skillRow("candidate")).toMatchObject({
			lifecycleState: "draft",
			successCount: 1,
			avgDurationMs: 300000,
		});
		expect(
			sqlite.prepare("SELECT count(*) AS count FROM skill_schedules").get()
				?.count,
		).toBe(0);
		insertRun({ id: "old-eval", skillId: "candidate", status: "completed" });
		sqlite.exec(
			`UPDATE skill_runs SET result = '{"certification":{"overallStatus":"passed"}}', skill_revision = 0 WHERE id = 'old-eval'`,
		);
		await recordSkillRunOutcome(db, "old-eval");
		expect(skillRow("candidate").lifecycleState).toBe("draft");
		insertRun({ id: "certified", skillId: "candidate", status: "completed" });
		sqlite.exec(
			`UPDATE skill_runs SET result = '{"certification":{"overallStatus":"passed"}}' WHERE id = 'certified'`,
		);
		await recordSkillRunOutcome(db, "certified");
		expect(skillRow("candidate")).toMatchObject({
			lifecycleState: "active",
			successCount: 3,
		});
		expect(
			sqlite.prepare("SELECT count(*) AS count FROM skill_schedules").get()
				?.count,
		).toBe(1);
	});
});
