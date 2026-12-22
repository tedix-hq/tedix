import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { countSkillUsagesLast24h } from "./flywheel/pulse";
import { SKILL_DEMOTION_CONSECUTIVE_FAILURES } from "./skill-lifecycle-types";
import {
	recordSkillRunOutcome,
	recordSkillUsageEvent,
	type RecordSkillUsageEventInput,
} from "./skill-usage";

const scheduledSkill =
	'---\nname: nightly\ncapabilities:\n  schedule:\n    cron: "0 2 * * *"\n---\n# Skill';

async function fixture(competingSql?: (query: string) => string | undefined) {
	const pendingWrites: Promise<void>[] = [];
	const { db, close, engine } = await createMigratedPostgres((query) => {
		const statement = competingSql?.(query);
		if (statement) pendingWrites.push(engine.exec(statement));
	});
	onTestFinished(async () => {
		try {
			await Promise.all(pendingWrites);
		} finally {
			await close();
		}
	});
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('org-1', 'Example', 'example'), ('org-2', 'Other', 'other'), ('org-other', 'Foreign', 'foreign');
		INSERT INTO policy_packs (id, organization_id, name, slug, published_at, definition)
		VALUES ('policy-1', 'org-1', 'Policy', 'policy', '2026-07-01',
		        '{"paceLayerPolicy":{"differentiation":{"evalRequired":false},"record":{"evalRequired":false}}}');
		INSERT INTO tedis (id, organization_id, name, slug, policy_pack_id)
		VALUES ('tedi-1', 'org-1', 'First', 'first', 'policy-1'),
		       ('tedi-2', 'org-1', 'Second', 'second', NULL),
		       ('tedi-author', 'org-1', 'Author', 'author', 'policy-1'),
		       ('tedi-reviewer', 'org-1', 'Reviewer', 'reviewer', NULL);
	`);
	const insertSkill = async (row: {
		id: string;
		lifecycleState?: string;
		content?: string;
	}) => {
		await engine.query(
			`INSERT INTO skill_entries (
					id, organization_id, tedi_id, title, slug, content, lifecycle_state
				) VALUES ($1, 'org-1', 'tedi-1', 'Deploy reconciler', $2, $3, $4)`,
			[
				row.id,
				`slug-${row.id}`,
				row.content ?? "# Skill",
				row.lifecycleState ?? "active",
			],
		);
	};

	const insertRun = async (row: {
		id: string;
		skillId: string;
		status: string;
		error?: string | null;
		executionEpoch?: number;
		restartRequestedAt?: string;
	}) => {
		await engine.query(
			`INSERT INTO skill_runs (
					id, organization_id, skill_id, tedi_id, workflow_instance_id,
					execution_epoch, restart_requested_at, status, error, workflow_source, skill_doc, runtime_environment,
					skill_revision, skill_slug, started_at, completed_at
				) VALUES ($1, 'org-1', $2, 'tedi-1', $3, $4, $5, $6, $7, 'export default {}', '# Skill', 'production', 1, 'slug',
					'2026-07-16T00:00:00.000Z', '2026-07-16T00:05:00.000Z')`,
			[
				row.id,
				row.skillId,
				`workflow-${row.id}`,
				row.executionEpoch ?? 0,
				row.restartRequestedAt ?? null,
				row.status,
				row.error ?? null,
			],
		);
	};

	const skillRow = async (id: string) => {
		const {
			rows: [skill],
		} = await engine.query<{
			successCount: number;
			failureCount: number;
			lastUsedAt: string | null;
			avgDurationMs: number | null;
			lifecycleState: string;
			reviewFlaggedAt: string | null;
			reviewFlagReason: string | null;
			paceLayer: string | null;
		}>(
			`SELECT success_count::int AS "successCount", failure_count::int AS "failureCount",
		          last_used_at AS "lastUsedAt", avg_duration_ms::int AS "avgDurationMs",
		          lifecycle_state AS "lifecycleState", review_flagged_at AS "reviewFlaggedAt",
		          review_flag_reason AS "reviewFlagReason", pace_layer AS "paceLayer"
		   FROM skill_entries WHERE id = $1`,
			[id],
		);
		return skill!;
	};

	const usageEvents = async (skillId: string) =>
		(
			await engine.query(
				`SELECT run_id AS "runId", execution_epoch::int AS "executionEpoch",
		       source, outcome, error, organization_id AS "organizationId", tedi_id AS "tediId"
		   FROM skill_usage_events WHERE skill_id = $1 ORDER BY execution_epoch, run_id`,
				[skillId],
			)
		).rows;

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
		engine,
	};
}

describe("recordSkillRunOutcome", () => {
	it("stamps a successful workflow run and increments successCount once", async () => {
		const { db, insertSkill, insertRun, skillRow, usageEvents } =
			await fixture();
		await insertSkill({ id: "skill-1", lifecycleState: "draft" });
		await insertRun({ id: "run-1", skillId: "skill-1", status: "completed" });

		await recordSkillRunOutcome(db, "run-1");
		expect(await recordSkillRunOutcome(db, "run-1")).toMatchObject({
			recorded: false,
			reason: "duplicate",
		});
		const skill = await skillRow("skill-1");
		expect(skill).toMatchObject({
			successCount: 1,
			failureCount: 0,
			lifecycleState: "active",
			paceLayer: "differentiation",
			avgDurationMs: 300_000,
		});
		expect(skill.lastUsedAt).toBeTruthy();
		expect(await usageEvents("skill-1")).toMatchObject([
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
		const { db, insertSkill, insertRun, skillRow, engine } = await fixture();
		await insertSkill({
			id: "skill-1",
			lifecycleState: "draft",
			content: scheduledSkill,
		});
		await insertSkill({
			id: "proposal",
			lifecycleState: "draft",
			content: scheduledSkill,
		});
		await engine.exec(
			`UPDATE skill_entries SET tags = '["workflow-improvement"]', source_skill_id = 'skill-1' WHERE id = 'proposal'`,
		);
		await insertRun({
			id: "proposal-run",
			skillId: "proposal",
			status: "completed",
		});
		await recordSkillRunOutcome(db, "proposal-run");
		expect((await skillRow("proposal")).lifecycleState).toBe("active");
		await insertRun({ id: "run-1", skillId: "skill-1", status: "completed" });
		await recordSkillRunOutcome(db, "run-1");
		const { rows: schedules } = await engine.query(
			'SELECT skill_id AS "skillId", tedi_id AS "tediId", cron, enabled FROM skill_schedules',
		);
		expect(schedules).toEqual([
			{
				skillId: "skill-1",
				tediId: "tedi-1",
				cron: "0 2 * * *",
				enabled: true,
			},
		]);
	});

	it("skips admission-marker failures (workflow never executed) and non-terminal runs", async () => {
		const { db, insertSkill, insertRun, skillRow, usageEvents } =
			await fixture();
		await insertSkill({ id: "skill-1" });
		await insertRun({
			id: "run-admission",
			skillId: "skill-1",
			status: "failed",
			error: "WORKFLOW_ADMISSION_CREATE_FAILED: engine rejected create",
		});
		await insertRun({ id: "run-live", skillId: "skill-1", status: "running" });
		await insertRun({
			id: "run-canceled",
			skillId: "skill-1",
			status: "canceled",
		});

		expect(await recordSkillRunOutcome(db, "run-admission")).toBeNull();
		expect(await recordSkillRunOutcome(db, "run-live")).toBeNull();
		expect(await recordSkillRunOutcome(db, "run-canceled")).toBeNull();
		expect(await recordSkillRunOutcome(db, "run-missing")).toBeNull();
		expect(await skillRow("skill-1")).toMatchObject({
			successCount: 0,
			failureCount: 0,
		});
		expect(await usageEvents("skill-1")).toHaveLength(0);
	});

	it("leaves the new epoch unclaimed until a pending restart completes", async () => {
		const { db, insertSkill, insertRun, skillRow, engine, usageEvents } =
			await fixture();
		await insertSkill({ id: "skill-1" });
		// The restart has reserved epoch 1, but terminal fields still describe epoch 0.
		await insertRun({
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
		await engine.query(
			`UPDATE skill_runs
				    SET status = 'completed', error = NULL, restart_requested_at = NULL
				  WHERE id = 'run-race'`,
			[],
		);
		await recordSkillRunOutcome(db, "run-race");
		expect(await usageEvents("skill-1")).toMatchObject([
			{
				runId: "run-race",
				executionEpoch: 0,
				outcome: "failure",
				error: "boom",
			},
			{ runId: "run-race", executionEpoch: 1, outcome: "success" },
		]);
		expect(await skillRow("skill-1")).toMatchObject({
			successCount: 1,
			failureCount: 1,
		});
	});
});

describe("recordSkillUsageEvent", () => {
	it("averages direct timings and keeps raw chat IDs without activating a draft", async () => {
		const { insertSkill, reportUsage, skillRow, usageEvents } = await fixture();
		await insertSkill({ id: "skill-draft", lifecycleState: "draft" });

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
		expect(await skillRow("skill-draft")).toMatchObject({
			successCount: 2,
			lifecycleState: "draft",
			avgDurationMs: 1000,
		});
		// The retrieved-to-used metric joins on the original chat ID.
		expect(await usageEvents("skill-draft")).toContainEqual(
			expect.objectContaining({ runId: "tedi-1:chat:99", source: "direct" }),
		);
	});

	it("keeps a crystallized source skill flagged for review through a muscle-memory failure streak", async () => {
		const { insertSkill, reportUsage, skillRow } = await fixture();
		await insertSkill({ id: "skill-src", lifecycleState: "crystallized" });

		const fail = () =>
			reportUsage({
				skillId: "skill-src",
				source: "muscle_memory",
				success: false,
				error: "sandbox threw",
			});
		await fail();
		const first = await skillRow("skill-src");
		expect(first.reviewFlaggedAt).toBeTruthy();
		expect(first.reviewFlagReason).toContain("sandbox threw");
		for (
			let failure = 1;
			failure < SKILL_DEMOTION_CONSECUTIVE_FAILURES;
			failure++
		) {
			await fail();
		}
		expect(await skillRow("skill-src")).toMatchObject({
			failureCount: SKILL_DEMOTION_CONSECUTIVE_FAILURES,
			lifecycleState: "crystallized",
			reviewFlaggedAt: first.reviewFlaggedAt,
		});
	});

	it("promotes active → proven on the fifth verified success, excluding direct reports", async () => {
		const { db, insertSkill, insertRun, reportUsage, skillRow } =
			await fixture();
		await insertSkill({ id: "skill-1" });
		const verify = async (id: string) => {
			await insertRun({ id, skillId: "skill-1", status: "completed" });
			await recordSkillRunOutcome(db, id);
		};
		await reportUsage({ skillId: "skill-1", success: true });
		for (let run = 1; run <= 4; run++) {
			await verify(`verified-${run}`);
		}
		expect(await skillRow("skill-1")).toMatchObject({
			successCount: 5,
			lifecycleState: "active",
		});
		await verify("verified-5");
		expect((await skillRow("skill-1")).lifecycleState).toBe("proven");
	});

	it("demotes proven to active but never disables an active skill after failures", async () => {
		const { insertSkill, reportUsage, skillRow } = await fixture();
		await insertSkill({ id: "skill-1", lifecycleState: "proven" });
		const fail = () => reportUsage({ skillId: "skill-1", success: false });
		for (let i = 0; i < 3; i++) {
			await fail();
		}
		expect((await skillRow("skill-1")).lifecycleState).toBe("active");
		await fail();
		expect((await skillRow("skill-1")).lifecycleState).toBe("active");
	});

	it("does not flag a skill for review over platform failures, only its own", async () => {
		const { insertSkill, reportUsage, skillRow } = await fixture();
		await insertSkill({ id: "skill-1" });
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
		expect(await skillRow("skill-1")).toMatchObject({
			failureCount: 3,
			reviewFlaggedAt: null,
		});

		await fail("boom");
		await fail("boom");
		expect((await skillRow("skill-1")).reviewFlaggedAt).toBeNull();
		await fail("boom");
		expect((await skillRow("skill-1")).reviewFlaggedAt).toBeTruthy();
	});

	it("reserves the workflow run ID for the canonical failure stamp", async () => {
		const { db, insertSkill, insertRun, reportUsage, skillRow, usageEvents } =
			await fixture();
		await insertSkill({ id: "skill-1" });
		await insertRun({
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
		expect(await usageEvents("skill-1")).toMatchObject([
			{
				runId: "run-shared",
				source: "workflow_run",
				outcome: "failure",
				error: "step deploy_verify exhausted retries",
			},
		]);
		expect(await skillRow("skill-1")).toMatchObject({
			successCount: 0,
			failureCount: 1,
		});
	});

	it("does not resurrect a concurrently archived skill (lifecycle patch is CAS-guarded)", async () => {
		let armed = true;
		const { db, insertSkill, insertRun, skillRow } = await fixture((query) => {
			// Interpose between the promotion read and lifecycle patch.
			if (
				armed &&
				/^\s*select/i.test(query) &&
				query.includes("skill_usage_events")
			) {
				armed = false;
				return "UPDATE skill_entries SET lifecycle_state = 'archived' WHERE id = 'skill-arc'";
			}
		});
		await insertSkill({ id: "skill-arc", lifecycleState: "draft" });
		await insertRun({
			id: "run-arc",
			skillId: "skill-arc",
			status: "completed",
		});

		// Without the guard this canonical success would compute draft → active
		// from the pre-archive read and resurrect the archived skill.
		const result = await recordSkillRunOutcome(db, "run-arc");
		expect(result).toMatchObject({ recorded: true, outcome: "success" });
		expect((await skillRow("skill-arc")).lifecycleState).toBe("archived");
	});

	it("rejects attempts to self-label telemetry as canonical workflow evidence", async () => {
		const { insertSkill, reportUsage } = await fixture();
		await insertSkill({ id: "skill-1", lifecycleState: "draft" });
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
		const { db, insertSkill, insertRun, reportUsage, skillRow } =
			await fixture();
		const fail = (skillId: string) => reportUsage({ skillId, success: false });
		for (const skillId of ["self-reported", "verified"]) {
			await insertSkill({ id: skillId });
			await fail(skillId);
			await fail(skillId);
		}
		await reportUsage({ skillId: "self-reported", success: true });
		await fail("self-reported");
		expect((await skillRow("self-reported")).reviewFlaggedAt).toBeTruthy();

		await insertRun({
			id: "verified-recovery",
			skillId: "verified",
			status: "completed",
		});
		await recordSkillRunOutcome(db, "verified-recovery");
		await fail("verified");
		expect((await skillRow("verified")).reviewFlaggedAt).toBeNull();
	});

	it("returns skill_not_found instead of throwing for unknown or cross-org skills", async () => {
		const { insertSkill, reportUsage, skillRow, engine } = await fixture();
		await insertSkill({ id: "skill-1" });
		for (const target of [
			{ skillId: "missing" },
			{ skillId: "skill-1", organizationId: "org-2" },
		]) {
			expect(await reportUsage({ ...target, success: true })).toMatchObject({
				recorded: false,
				reason: "skill_not_found",
			});
		}
		expect((await skillRow("skill-1")).successCount).toBe(0);
		expect(
			(await engine.query("SELECT id FROM skill_usage_events")).rows,
		).toEqual([]);
	});
});

describe("countSkillUsagesLast24h", () => {
	it("counts both outcomes only inside the tenant, tedi, and time window", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`
			INSERT INTO skill_entries (id, organization_id, title, content)
			VALUES ('skill-1', 'org-1', 'First', ''), ('skill-2', 'org-2', 'Second', '');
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
		const { db, engine, insertSkill, insertRun, skillRow } = await fixture();
		await insertSkill({
			id: "candidate",
			lifecycleState: "draft",
			content: scheduledSkill,
		});
		await engine.exec(
			`UPDATE policy_packs SET definition = '{"paceLayerPolicy":{"differentiation":{"evalRequired":true}}}'`,
		);
		await insertRun({
			id: "uncertified",
			skillId: "candidate",
			status: "completed",
		});
		await recordSkillRunOutcome(db, "uncertified");
		expect(await skillRow("candidate")).toMatchObject({
			lifecycleState: "draft",
			successCount: 1,
			avgDurationMs: 300000,
		});
		expect(
			(
				await engine.query<{ count: number }>(
					"SELECT count(*)::int AS count FROM skill_schedules",
				)
			).rows[0]?.count,
		).toBe(0);
		await insertRun({
			id: "old-eval",
			skillId: "candidate",
			status: "completed",
		});
		await engine.exec(
			`UPDATE skill_runs SET result = '{"certification":{"overallStatus":"passed"}}', skill_revision = 0 WHERE id = 'old-eval'`,
		);
		await recordSkillRunOutcome(db, "old-eval");
		expect((await skillRow("candidate")).lifecycleState).toBe("draft");
		await insertRun({
			id: "certified",
			skillId: "candidate",
			status: "completed",
		});
		await engine.exec(
			`UPDATE skill_runs SET result = '{"certification":{"overallStatus":"passed"}}' WHERE id = 'certified'`,
		);
		await recordSkillRunOutcome(db, "certified");
		expect(await skillRow("candidate")).toMatchObject({
			lifecycleState: "active",
			successCount: 3,
		});
		expect(
			(
				await engine.query<{ count: number }>(
					"SELECT count(*)::int AS count FROM skill_schedules",
				)
			).rows[0]?.count,
		).toBe(1);
	});
});
