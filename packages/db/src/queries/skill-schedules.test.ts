import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import type { DbClient } from "../client";
import { createMigratedPostgres } from "../test/test-postgres";
import { getGovernedLearningScheduleStates } from "./flywheel/cron-executions";
import { listLatestSkillScheduleRunResults } from "./skill-runs/reports";
import {
	advanceSkillScheduleToSlot,
	listDueSkillSchedules,
	listSchedulesWithFailedLastRun,
	recordSkillScheduleDispatch,
	recordSkillScheduleError,
	recordSkillScheduleRetry,
	recordSkillScheduleSuppressed,
} from "./skill-schedules/dispatch";
import {
	insertActivatedSkillSchedule,
	pauseSkillSchedule,
} from "./skill-schedules/lifecycle";
import {
	getSkillSchedule,
	listSkillSchedules,
	listSkillSchedulesPage,
} from "./skill-schedules/reads";

const seedSchedules = `
	INSERT INTO organizations (id, name, slug)
	VALUES ('org-1', 'Example', 'example'), ('org-2', 'Other', 'other');
	INSERT INTO tedis (id, organization_id, name, slug)
	VALUES ('tedi-1', 'org-1', 'First', 'first'), ('tedi-2', 'org-2', 'Second', 'second');
	INSERT INTO skill_entries (
		id, organization_id, tedi_id, slug, title, description, content,
		lifecycle_state
	)
	VALUES (
		'skill-1', 'org-1', 'tedi-1',
		'platform-brain-reflection-dogfood', 'Brain reflection',
		'Reflects on durable memory', '# Brain reflection', 'active'
	);
	INSERT INTO skill_schedules (
		id, organization_id, skill_id, tedi_id, cron, params, enabled,
		next_fire_at
	) VALUES (
		'schedule-1', 'org-1', 'skill-1', 'tedi-1', '0 * * * *', '{}', true,
		'2026-07-25T04:00:00.000Z'
	);
`;

describe("skill schedules", () => {
	let engine: Awaited<ReturnType<typeof createMigratedPostgres>>["engine"];
	let db: DbClient;

	beforeEach(async () => {
		const fixture = await createMigratedPostgres();
		onTestFinished(fixture.close);
		({ db, engine } = fixture);
		await engine.exec(seedSchedules);
	});

	it("shows an operator's newer run even if the timer has never fired", async () => {
		await engine.exec(`
			INSERT INTO skill_runs (skill_revision, id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, started_at, created_by, params, certification) VALUES
				(1, 'manual', 'org-1', 'skill-1', 'tedi-1', 'wf-manual', 'production', 'completed', '2026-11-12 08:01:00', 'user:pat', '{}', false),
				(1, 'staging', 'org-1', 'skill-1', 'tedi-1', 'wf-staging', 'staging', 'failed', '2026-11-12T08:02:00.000Z', 'user:pat', '{}', false),
				(1, 'other-tedi', 'org-1', 'skill-1', 'tedi-2', 'wf-other-tedi', 'production', 'failed', '2026-11-12T08:03:00.000Z', 'user:pat', '{}', false),
				(1, 'private', 'org-1', 'skill-1', 'tedi-1', 'wf-private', 'production', 'failed', '2026-11-12T08:04:00.000Z', 'user:pat', '{"projectId":"private-project"}', false),
				(1, 'test', 'org-1', 'skill-1', 'tedi-1', 'wf-test', 'production', 'failed', '2026-11-12T08:05:00.000Z', 'user:pat', '{}', true);
		`);
		const results = () =>
			listLatestSkillScheduleRunResults(
				db,
				"org-1",
				"production",
				["skill-1"],
				"private-project",
			);
		expect(await results()).toMatchObject([
			{ id: "manual", status: "completed" },
		]);

		await engine.exec(`
			INSERT INTO skill_runs (skill_revision, id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, started_at, created_by, error)
			VALUES (1, 'scheduled', 'org-1', 'skill-1', 'tedi-1', 'wf-scheduled', 'production', 'skipped', '2026-11-12T08:06:00.000Z', 'schedule', 'Tedi paused');
		`);
		expect(await results()).toMatchObject([
			{ id: "scheduled", status: "skipped", skipReason: "Tedi paused" },
		]);
	});

	it("moves a timer to its local slot once without overwriting run history", async () => {
		await engine.exec(
			"UPDATE skill_schedules SET last_run_id = 'previous-run'",
		);
		const schedule = (await getSkillSchedule(db, "skill-1", "org-1"))!;
		await advanceSkillScheduleToSlot(db, schedule, "2026-07-25T06:00:00.000Z");
		await advanceSkillScheduleToSlot(db, schedule, "2026-07-26T06:00:00.000Z");
		expect(await getSkillSchedule(db, "skill-1", "org-1")).toMatchObject({
			nextFireAt: "2026-07-25T06:00:00.000Z",
			lastRunId: "previous-run",
			lastFireAt: null,
		});
	});

	it("finds a recently fired schedule whose scheduled run failed and repoints it once", async () => {
		await engine.exec(`
			INSERT INTO skill_runs (skill_revision, id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, error, started_at, created_by) VALUES
				(1, 'run-1', 'org-1', 'skill-1', 'tedi-1', 'workflow-1', 'production', 'failed', 'D1 DB is overloaded', '2026-11-11 08:00:19', 'schedule');
			UPDATE skill_schedules SET last_fire_at = '2026-11-11T08:00:00.000Z', last_run_id = 'run-1';
		`);
		const rows = await listSchedulesWithFailedLastRun(
			db,
			"2026-11-11T05:00:00.000Z",
		);
		expect(rows).toEqual([
			expect.objectContaining({
				schedule: expect.objectContaining({
					id: "schedule-1",
					lastRunId: "run-1",
				}),
				runError: "D1 DB is overloaded",
				runStartedAt: "2026-11-11 08:00:19",
			}),
		]);
		expect(
			await listSchedulesWithFailedLastRun(db, "2026-11-11T09:00:00.000Z"),
		).toEqual([]);
		await recordSkillScheduleRetry(db, {
			scheduleId: "schedule-1",
			failedRunId: "run-1",
			runId: "run-2",
		});
		await recordSkillScheduleRetry(db, {
			scheduleId: "schedule-1",
			failedRunId: "run-1",
			runId: "run-3",
		});
		expect((await getSkillSchedule(db, "skill-1", "org-1"))?.lastRunId).toBe(
			"run-2",
		);
	});

	it("pauses only the owning org timer and resumes it on activation", async () => {
		await pauseSkillSchedule(db, "skill-1", "other-org");
		expect((await getSkillSchedule(db, "skill-1"))?.enabled).toBe(true);
		await pauseSkillSchedule(db, "skill-1", "org-1");
		expect((await getSkillSchedule(db, "skill-1"))?.enabled).toBe(false);
		await insertActivatedSkillSchedule(
			db,
			{
				id: "skill-1",
				tags: null,
				organizationId: "org-1",
				tediId: "tedi-1",
				content:
					'---\nrunsAt:\n  timeZone: Europe/Berlin\n  times: ["09:00"]\ncapabilities:\n  schedule:\n    cron: "0 8 * * *"\n    enabled: true\n---',
			},
			Date.parse("2026-07-25T04:01:00.000Z"),
		);
		expect(await getSkillSchedule(db, "skill-1")).toMatchObject({
			id: "schedule-1",
			enabled: true,
			nextFireAt: "2026-07-25T07:00:00.000Z",
		});
	});

	it("excludes an archived enabled timer before applying the due limit", async () => {
		await engine.exec(`
			UPDATE skill_entries SET lifecycle_state = 'archived';
			INSERT INTO skill_entries (id, organization_id, title, content) VALUES ('live', 'org-2', 'Live', '# Live');
			INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, cron, params, enabled, next_fire_at)
			VALUES ('live-timer', 'org-2', 'live', 'tedi-2', '0 8 * * *', '{}', true, '2026-07-25T05:00:00.000Z');
		`);
		expect(await listDueSkillSchedules(db, "2026-07-25T04:59:59.999Z")).toEqual(
			[],
		);
		expect(
			(await listDueSkillSchedules(db, "2026-07-25T05:00:00.000Z", 1)).map(
				(row) => row.id,
			),
		).toEqual(["live-timer"]);
	});

	it("hides archived timers before pagination and restores their paused rows", async () => {
		await engine.exec(`
			UPDATE skill_entries SET lifecycle_state = 'archived';
			UPDATE skill_schedules SET enabled = false;
			INSERT INTO skill_entries (id, organization_id, lifecycle_state, title, content) VALUES
				('live', 'org-1', NULL, 'Live', '# Live'), ('foreign', 'org-2', 'archived', 'Foreign', '# Foreign');
			INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, cron, params, enabled, next_fire_at) VALUES
				('live-timer', 'org-1', 'live', 'tedi-1', '0 8 * * *', '{}', false, '2026-07-25T05:00:00.000Z'),
				('foreign-timer', 'org-1', 'foreign', 'tedi-1', '0 8 * * *', '{}', false, '2026-07-25T06:00:00.000Z');
		`);
		const filters = { enabled: false, tediId: "tedi-1", limit: 1 };
		expect(
			(await listSkillSchedules(db, "org-1", filters)).map((row) => row.id),
		).toEqual(["live-timer"]);
		const page = await listSkillSchedulesPage(db, "org-1", filters);
		expect(page.total).toBe(2);
		expect(page.schedules.map((row) => row.id)).toEqual(["live-timer"]);
		expect(
			(
				await listSkillSchedulesPage(db, "org-1", { ...filters, offset: 1 })
			).schedules.map((row) => row.id),
		).toEqual(["foreign-timer"]);
		expect(await getSkillSchedule(db, "skill-1", "org-1")).toMatchObject({
			id: "schedule-1",
			enabled: false,
		});
		await engine.exec(
			"UPDATE skill_entries SET lifecycle_state = 'active' WHERE id = 'skill-1'",
		);
		const restored = await listSkillSchedulesPage(db, "org-1", {
			skillId: "skill-1",
		});
		expect(restored.schedules).toEqual([
			expect.objectContaining({ id: "schedule-1", enabled: false }),
		]);
	});

	it("does not schedule an activated improvement copy", async () => {
		await insertActivatedSkillSchedule(db, {
			id: "proposal",
			organizationId: "org-1",
			tediId: "tedi-1",
			tags: ["workflow-improvement"],
			content:
				'---\ncapabilities:\n  schedule:\n    cron: "0 8 * * *"\n---\n# Proposal',
		});
		expect(await getSkillSchedule(db, "proposal")).toBeUndefined();
	});

	it("excludes direct and same-org Work references to a private project", async () => {
		await engine.exec(`
			UPDATE skill_schedules SET params = '{"projectIds":["project-public","project-private"]}' WHERE id = 'schedule-1';
			INSERT INTO projects (id, org_id, key, name, created_at)
			VALUES ('project-private', 'org-1', 'PRIVATE', 'Private', '2026-07-01'),
			       ('project-public', 'org-1', 'PUBLIC', 'Public', '2026-07-01');
			INSERT INTO work_items (id, org_id, project_id, title, created_at, updated_at, admission_spec_revision) VALUES
				('item-private', 'org-1', 'project-private', 'Private', '2026-07-01', '2026-07-01', 'test'),
				('item-public', 'org-1', 'project-public', 'Public', '2026-07-01', '2026-07-01', 'test'),
				('item-other-org', 'org-2', 'project-private', 'Other', '2026-07-01', '2026-07-01', 'test');
			INSERT INTO skill_entries (id, organization_id, tedi_id, title, content) VALUES
				('skill-private', 'org-1', 'tedi-1', 'Private', '# Private'),
				('skill-public', 'org-1', 'tedi-1', 'Public', '# Public'),
				('skill-same-text', 'org-1', 'tedi-1', 'Same text', '# Same text');
			INSERT INTO skill_schedules (
				id, organization_id, skill_id, tedi_id, cron, params, enabled,
				next_fire_at
			) VALUES
				('schedule-private', 'org-1', 'skill-private', 'tedi-1', '0 9 * * *',
					'{"healthWorkItemId":"item-private"}', true, '2026-07-28T09:00:00.000Z'),
				('schedule-public', 'org-1', 'skill-public', 'tedi-1', '0 9 * * *',
					'{"healthWorkItemId":"item-public"}', true, '2026-07-28T09:00:00.000Z'),
				('schedule-same-text', 'org-1', 'skill-same-text', 'tedi-1', '0 9 * * *',
					'{"healthWorkItemId":"item-other-org"}', true, '2026-07-28T09:00:00.000Z');
		`);

		const result = await listSkillSchedulesPage(db, "org-1", {
			excludeParamsReferenceId: "project-private",
		});

		expect(result.schedules.map((schedule) => schedule.id)).toEqual([
			"schedule-public",
			"schedule-same-text",
		]);
		expect(result.total).toBe(2);
	});

	it("searches skill metadata by a long case-insensitive description", async () => {
		const description =
			"Sends the weekly customer report to every regional account manager";
		await engine.exec(`
			INSERT INTO skill_entries (
				id, organization_id, tedi_id, slug, title, description, content,
				lifecycle_state
			) VALUES (
				'skill-2', 'org-1', 'tedi-1', 'weekly-digest', 'Weekly digest',
				'${description}', '# Weekly digest', 'active'
			);
			INSERT INTO skill_schedules (
				id, organization_id, skill_id, tedi_id, cron, params, enabled,
				next_fire_at
			) VALUES (
				'schedule-2', 'org-1', 'skill-2', 'tedi-1', '0 9 * * 1', '{}', true,
				'2026-07-28T09:00:00.000Z'
			);
		`);

		const result = await listSkillSchedulesPage(db, "org-1", {
			query: description.toUpperCase(),
		});

		expect(result.total).toBe(1);
		expect(result.schedules).toEqual([
			expect.objectContaining({
				id: "schedule-2",
				skillTitle: "Weekly digest",
				lifecycleState: "active",
			}),
		]);
	});

	describe("budget suppression", () => {
		const clearedBlock = {
			lastBudgetBlockedAt: null,
			lastBudgetBlockedReason: null,
			lastBudgetResetAt: null,
			lastBudgetAdmissionClass: null,
		};

		beforeEach(async () => {
			await engine.exec(
				"UPDATE skill_schedules SET last_error = 'old failure', last_run_id = 'previous-run'",
			);
			await recordSkillScheduleSuppressed(db, {
				scheduleId: "schedule-1",
				scheduledFireAt: "2026-07-25T04:00:00.000Z",
				nextFireAt: "2026-07-25T05:00:00.000Z",
				reason: "protected learning slice exhausted",
				resetAt: "2026-07-26T00:00:00.000Z",
				admissionClass: "governed_learning",
			});
		});

		it("exposes the block without replacing run history and clears it on dispatch", async () => {
			expect(await getSkillSchedule(db, "skill-1", "org-1")).toMatchObject({
				lastError: null,
				lastRunId: "previous-run",
				nextFireAt: "2026-07-25T05:00:00.000Z",
			});
			expect(
				await getGovernedLearningScheduleStates(db, {
					orgId: "org-1",
					tediId: "tedi-1",
				}),
			).toEqual([
				expect.objectContaining({
					cronName: "brain-reflection",
					lastBudgetBlockedAt: "2026-07-25T04:00:00.000Z",
					lastBudgetBlockedReason: "protected learning slice exhausted",
					lastBudgetResetAt: "2026-07-26T00:00:00.000Z",
					lastBudgetAdmissionClass: "governed_learning",
				}),
			]);
			await recordSkillScheduleDispatch(db, {
				scheduleId: "schedule-1",
				scheduledFireAt: "2026-07-25T05:00:00.000Z",
				nextFireAt: "2026-07-25T06:00:00.000Z",
				runId: "run-1",
			});
			expect(await getSkillSchedule(db, "skill-1", "org-1")).toMatchObject({
				...clearedBlock,
				lastRunId: "run-1",
			});
		});

		it("clears the block on a real error without advancing the timer", async () => {
			const schedule = (await getSkillSchedule(db, "skill-1", "org-1"))!;
			await recordSkillScheduleError(db, schedule, "runtime unavailable");
			expect(await getSkillSchedule(db, "skill-1", "org-1")).toMatchObject({
				...clearedBlock,
				lastError: "runtime unavailable",
				nextFireAt: "2026-07-25T05:00:00.000Z",
			});
		});
	});

	it("does not record a failure for a schedule that changed after the scan", async () => {
		const schedule = (await getSkillSchedule(db, "skill-1", "org-1"))!;
		await pauseSkillSchedule(db, "skill-1", "org-1");
		await recordSkillScheduleError(
			db,
			schedule,
			"stale admission failure",
			"2026-07-25T05:00:00.000Z",
		);
		expect(await getSkillSchedule(db, "skill-1", "org-1")).toMatchObject({
			enabled: false,
			nextFireAt: schedule.nextFireAt,
			lastError: null,
		});
	});
});
