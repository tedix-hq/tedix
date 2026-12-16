import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { getGovernedLearningScheduleStates } from "./flywheel/cron-executions";
import {
	advanceSkillScheduleToSlot,
	migrateFactorySlotGuard,
	listSkillSchedules,
	listSkillSchedulesPage,
	listDueSkillSchedules,
	getSkillSchedule,
	pauseSkillSchedule,
	insertActivatedSkillSchedule,
	recordSkillScheduleDispatch,
	recordSkillScheduleError,
	recordSkillScheduleSuppressed,
	listSchedulesWithFailedLastRun,
	recordSkillScheduleRetry,
} from "./skill-schedules";

describe("skill schedule budget state", () => {
	let sqlite: DatabaseSync;
	let db: ReturnType<typeof createDbClient>;

	beforeEach(() => {
		sqlite = createMigratedSqlite({ foreignKeys: false });
		sqlite.exec(`
			INSERT INTO skill_schedules (
				id, organization_id, skill_id, tedi_id, cron, params, enabled,
				next_fire_at
			) VALUES (
				'schedule-1', 'org-1', 'skill-1', 'tedi-1', '0 * * * *', '{}', 1,
				'2026-07-25T04:00:00.000Z'
			);
			INSERT INTO skill_entries (
				id, organization_id, tedi_id, slug, title, description, content,
				lifecycle_state
			)
			VALUES (
				'skill-1', 'org-1', 'tedi-1',
				'platform-brain-reflection-dogfood', 'Brain reflection',
				'Reflects on durable memory', '# Brain reflection', 'active'
			);
		`);
		db = createDbClient(createD1Facade(sqlite));
	});

	it("migrates local slots without overwriting run history or concurrent skill edits", async () => {
		const files = { "scripts/workflow.ts": "old" };
		sqlite
			.prepare("UPDATE skill_entries SET files = ? WHERE id = 'skill-1'")
			.run(JSON.stringify(files));
		const skill = {
			id: "skill-1",
			organizationId: "org-1",
			revision: 1,
			files,
		};
		expect(
			await migrateFactorySlotGuard(
				db,
				{ ...skill, organizationId: "other" },
				{ "scripts/workflow.ts": "new" },
			),
		).toBe(false);
		expect(
			await migrateFactorySlotGuard(db, skill, {
				"scripts/workflow.ts": "new",
			}),
		).toBe(true);
		expect(
			await migrateFactorySlotGuard(db, skill, {
				"scripts/workflow.ts": "stale",
			}),
		).toBe(false);
		const migrated = sqlite
			.prepare("SELECT files, revision FROM skill_entries WHERE id = 'skill-1'")
			.get();
		expect(migrated).toMatchObject({
			files: JSON.stringify({ "scripts/workflow.ts": "new" }),
			revision: 2,
		});
		sqlite.exec("UPDATE skill_schedules SET last_run_id = 'previous-run'");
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
		sqlite.exec(`
			INSERT INTO skill_runs (id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, error, started_at, created_by) VALUES
				('run-1', 'org-1', 'skill-1', 'tedi-1', 'workflow-1', 'production', 'failed', 'D1 DB is overloaded', '2026-11-11 08:00:19', 'schedule');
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
		await insertActivatedSkillSchedule(db, {
			id: "skill-1",
			tags: null,
			organizationId: "org-1",
			tediId: "tedi-1",
			content:
				'---\ncapabilities:\n  schedule:\n    cron: "0 * * * *"\n    enabled: true\n---',
		});
		expect((await getSkillSchedule(db, "skill-1"))?.enabled).toBe(true);
	});

	it("excludes an archived enabled timer before applying the due limit", async () => {
		sqlite.exec(`
			UPDATE skill_entries SET lifecycle_state = 'archived';
			INSERT INTO skill_entries (id, organization_id, title, content) VALUES ('live', 'org-2', 'Live', '# Live');
			INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, cron, params, enabled, next_fire_at)
			VALUES ('live-timer', 'org-2', 'live', 'tedi-2', '0 8 * * *', '{}', 1, '2026-07-25T05:00:00.000Z');
		`);
		expect(
			(await listDueSkillSchedules(db, "2026-07-26T00:00:00.000Z", 1)).map(
				(row) => row.id,
			),
		).toEqual(["live-timer"]);
	});

	it("hides archived timers before pagination and restores their paused rows", async () => {
		sqlite.exec(`
			UPDATE skill_entries SET lifecycle_state = 'archived';
			UPDATE skill_schedules SET enabled = 0;
			INSERT INTO skill_entries (id, organization_id, lifecycle_state, title, content) VALUES
				('live', 'org-1', NULL, 'Live', '# Live'), ('foreign', 'org-2', 'archived', 'Foreign', '# Foreign');
			INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, cron, params, enabled, next_fire_at) VALUES
				('live-timer', 'org-1', 'live', 'tedi-1', '0 8 * * *', '{}', 0, '2026-07-25T05:00:00.000Z'),
				('foreign-timer', 'org-1', 'foreign', 'tedi-1', '0 8 * * *', '{}', 0, '2026-07-25T06:00:00.000Z');
		`);
		const filters = { enabled: false, tediId: "tedi-1", limit: 1 };
		expect(
			(await listSkillSchedules(db, "org-1", filters)).map((row) => row.id),
		).toEqual(["live-timer"]);
		const page = await listSkillSchedulesPage(db, "org-1", {
			...filters,
			query: "0",
		});
		expect(page.total).toBe(2);
		expect(page.schedules.map((row) => row.id)).toEqual(["live-timer"]);
		expect(
			(
				await listSkillSchedulesPage(db, "org-1", { ...filters, offset: 1 })
			).schedules.map((row) => row.id),
		).toEqual(["foreign-timer"]);
		expect(
			await listSkillSchedules(db, "org-1", { skillId: "skill-1" }),
		).toEqual([]);
		expect(
			await listSkillSchedulesPage(db, "org-1", { skillId: "skill-1" }),
		).toEqual({ schedules: [], total: 0 });
		expect(await getSkillSchedule(db, "skill-1", "org-1")).toMatchObject({
			id: "schedule-1",
			enabled: false,
			cron: "0 * * * *",
		});
		sqlite.exec(
			"UPDATE skill_entries SET lifecycle_state = 'active' WHERE id = 'skill-1'",
		);
		for (const rows of [
			await listSkillSchedules(db, "org-1", { skillId: "skill-1" }),
			(await listSkillSchedulesPage(db, "org-1", { skillId: "skill-1" }))
				.schedules,
		]) {
			expect(rows).toEqual([
				expect.objectContaining({
					id: "schedule-1",
					enabled: false,
					cron: "0 * * * *",
				}),
			]);
		}
	});

	it("fixes archived enabled timers across organizations and reports an idempotent count", () => {
		sqlite.exec(`
			UPDATE skill_entries SET lifecycle_state = 'archived';
			INSERT INTO skill_entries (id, organization_id, lifecycle_state, title, content) VALUES ('archived-2', 'org-2', 'archived', 'Archived', '# Archived'), ('paused-2', 'org-2', 'archived', 'Paused', '# Paused'), ('live', 'org-2', 'active', 'Live', '# Live');
			INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, cron, params, enabled, next_fire_at) VALUES
			('timer-2', 'org-2', 'archived-2', 'tedi-2', '0 8 * * *', '{}', 1, '2026-07-25T05:00:00.000Z'),
			('paused', 'org-2', 'paused-2', 'tedi-2', '0 8 * * *', '{}', 0, '2026-07-25T05:00:00.000Z'),
			('live', 'org-2', 'live', 'tedi-2', '0 8 * * *', '{}', 1, '2026-07-25T05:00:00.000Z');
		`);
		const repair = readFileSync(
			new URL(
				"../../../../scripts/skills/pause-archived-schedules.sql",
				import.meta.url,
			),
			"utf8",
		);
		const [update, report] = repair.split(";").filter((part) => part.trim());
		sqlite.exec(update!);
		expect(sqlite.prepare(report!).get()).toEqual({ paused_count: 2 });
		expect(
			sqlite
				.prepare("SELECT enabled FROM skill_schedules WHERE id = 'live'")
				.get(),
		).toEqual({ enabled: 1 });
		sqlite.exec(update!);
		expect(sqlite.prepare(report!).get()).toEqual({ paused_count: 0 });
	});

	it("does not schedule an activated improvement copy", async () => {
		const inserted = await insertActivatedSkillSchedule(db, {
			id: "proposal",
			organizationId: "org-1",
			tediId: "tedi-1",
			tags: ["workflow-improvement"],
			content:
				'---\ncapabilities:\n  schedule:\n    cron: "0 8 * * *"\n---\n# Proposal',
		});
		expect(inserted).toBe(false);
		expect(await getSkillSchedule(db, "proposal")).toBeUndefined();
	});

	it("searches canonical skill metadata and reports an accurate page total", async () => {
		sqlite.exec(`
			INSERT INTO skill_entries (
				id, organization_id, tedi_id, slug, title, description, content,
				lifecycle_state
			) VALUES (
				'skill-2', 'org-1', 'tedi-1', 'weekly-digest',
				'Weekly digest', 'Sends the customer report', '# Weekly digest', 'active'
			);
			INSERT INTO skill_schedules (
				id, organization_id, skill_id, tedi_id, cron, params, enabled,
				next_fire_at
			) VALUES (
				'schedule-2', 'org-1', 'skill-2', 'tedi-1', '0 9 * * 1', '{}', 1,
				'2026-07-28T09:00:00.000Z'
			);
		`);

		const result = await listSkillSchedulesPage(db, "org-1", {
			limit: 1,
			offset: 0,
			query: "CUSTOMER",
		});

		expect(result.total).toBe(1);
		expect(result.schedules).toEqual([
			expect.objectContaining({
				id: "schedule-2",
				skillTitle: "Weekly digest",
				lifecycleState: "active",
				lastError: null,
			}),
		]);
	});

	it("leaves out schedules whose params name an excluded id", async () => {
		sqlite.exec(`
			INSERT INTO skill_entries (id, organization_id, tedi_id, title, content)
				VALUES ('skill-private', 'org-1', 'tedi-1', 'Private', '# Private');
			INSERT INTO skill_schedules (
				id, organization_id, skill_id, tedi_id, cron, params, enabled,
				next_fire_at
			) VALUES (
				'schedule-private', 'org-1', 'skill-private', 'tedi-1', '0 9 * * *',
				'{"projectIds":["project-public","project-private"]}', 1,
				'2026-07-28T09:00:00.000Z'
			);
		`);

		const result = await listSkillSchedulesPage(db, "org-1", {
			excludeParamsReferenceId: "project-private",
		});

		expect(result.schedules.map((schedule) => schedule.id)).not.toContain(
			"schedule-private",
		);
		expect(result.total).toBe(result.schedules.length);
		expect(
			(await listSkillSchedulesPage(db, "org-1", {})).schedules.map(
				(schedule) => schedule.id,
			),
		).toContain("schedule-private");
	});

	it("leaves out schedules whose params name a Work Item in the excluded project", async () => {
		sqlite.exec(`
			INSERT INTO work_items (id, org_id, project_id, title, created_at, admission_spec_revision) VALUES
				('item-private', 'org-1', 'project-private', 'Private', '2026-07-01', 'test'),
				('item-public', 'org-1', 'project-public', 'Public', '2026-07-01', 'test'),
				('item-other-org', 'org-2', 'project-private', 'Other', '2026-07-01', 'test');
			INSERT INTO skill_entries (id, organization_id, tedi_id, title, content) VALUES
				('skill-private', 'org-1', 'tedi-1', 'Private', '# Private'),
				('skill-public', 'org-1', 'tedi-1', 'Public', '# Public'),
				('skill-same-text', 'org-1', 'tedi-1', 'Same text', '# Same text');
			INSERT INTO skill_schedules (
				id, organization_id, skill_id, tedi_id, cron, params, enabled,
				next_fire_at
			) VALUES
				('schedule-private', 'org-1', 'skill-private', 'tedi-1', '0 9 * * *',
					'{"healthWorkItemId":"item-private"}', 1, '2026-07-28T09:00:00.000Z'),
				('schedule-public', 'org-1', 'skill-public', 'tedi-1', '0 9 * * *',
					'{"healthWorkItemId":"item-public"}', 1, '2026-07-28T09:00:00.000Z'),
				('schedule-same-text', 'org-1', 'skill-same-text', 'tedi-1', '0 9 * * *',
					'{"healthWorkItemId":"item-other-org"}', 1, '2026-07-28T09:00:00.000Z');
		`);

		const result = await listSkillSchedulesPage(db, "org-1", {
			excludeParamsReferenceId: "project-private",
		});

		expect(result.schedules.map((schedule) => schedule.id)).toEqual([
			"schedule-1",
			"schedule-public",
			"schedule-same-text",
		]);
		expect(result.total).toBe(3);
	});

	it("matches a query longer than D1's 50-byte LIKE pattern cap", async () => {
		// The LIKE this replaced turned any 48+ character search into a D1_ERROR.
		const description =
			"Sends the weekly customer report to every regional account manager";
		sqlite.exec(`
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
				'schedule-2', 'org-1', 'skill-2', 'tedi-1', '0 9 * * 1', '{}', 1,
				'2026-07-28T09:00:00.000Z'
			);
		`);

		const result = await listSkillSchedulesPage(db, "org-1", {
			query: description.toUpperCase(),
		});

		expect(result.total).toBe(1);
		expect(result.schedules.map((schedule) => schedule.id)).toEqual([
			"schedule-2",
		]);
	});

	it("records a structured non-error block and clears it on dispatch", async () => {
		await recordSkillScheduleSuppressed(db, {
			scheduleId: "schedule-1",
			scheduledFireAt: "2026-07-25T04:00:00.000Z",
			nextFireAt: "2026-07-25T05:00:00.000Z",
			reason: "protected learning slice exhausted",
			resetAt: "2026-07-26T00:00:00.000Z",
			admissionClass: "governed_learning",
		});
		expect(
			sqlite
				.prepare(
					`SELECT last_error, last_budget_blocked_at,
						last_budget_blocked_reason, last_budget_reset_at,
						last_budget_admission_class, last_run_id
					FROM skill_schedules WHERE id = 'schedule-1'`,
				)
				.get(),
		).toEqual({
			last_error: null,
			last_budget_blocked_at: "2026-07-25T04:00:00.000Z",
			last_budget_blocked_reason: "protected learning slice exhausted",
			last_budget_reset_at: "2026-07-26T00:00:00.000Z",
			last_budget_admission_class: "governed_learning",
			last_run_id: null,
		});
		expect(
			await getGovernedLearningScheduleStates(db, {
				orgId: "org-1",
				tediId: "tedi-1",
			}),
		).toEqual([
			{
				cronName: "brain-reflection",
				enabled: 1,
				lastBudgetBlockedAt: "2026-07-25T04:00:00.000Z",
				lastBudgetBlockedReason: "protected learning slice exhausted",
				lastBudgetResetAt: "2026-07-26T00:00:00.000Z",
				lastBudgetAdmissionClass: "governed_learning",
			},
		]);

		await recordSkillScheduleDispatch(db, {
			scheduleId: "schedule-1",
			scheduledFireAt: "2026-07-25T05:00:00.000Z",
			nextFireAt: "2026-07-25T06:00:00.000Z",
			runId: "run-1",
		});
		expect(
			sqlite
				.prepare(
					`SELECT last_budget_blocked_at, last_budget_blocked_reason,
						last_budget_reset_at, last_budget_admission_class, last_run_id
					FROM skill_schedules WHERE id = 'schedule-1'`,
				)
				.get(),
		).toEqual({
			last_budget_blocked_at: null,
			last_budget_blocked_reason: null,
			last_budget_reset_at: null,
			last_budget_admission_class: null,
			last_run_id: "run-1",
		});
	});

	it("clears an old budget block when the next occurrence is a real error", async () => {
		await recordSkillScheduleSuppressed(db, {
			scheduleId: "schedule-1",
			scheduledFireAt: "2026-07-25T04:00:00.000Z",
			nextFireAt: "2026-07-25T05:00:00.000Z",
			reason: "background exhausted",
			resetAt: "2026-07-26T00:00:00.000Z",
			admissionClass: "background",
		});
		const schedule = (await getSkillSchedule(db, "skill-1", "org-1"))!;
		await recordSkillScheduleError(db, schedule, "runtime unavailable");
		expect(
			sqlite
				.prepare(
					`SELECT last_error, last_budget_blocked_at,
						last_budget_blocked_reason, last_budget_reset_at,
						last_budget_admission_class, next_fire_at
					FROM skill_schedules WHERE id = 'schedule-1'`,
				)
				.get(),
		).toEqual({
			last_error: "runtime unavailable",
			last_budget_blocked_at: null,
			last_budget_blocked_reason: null,
			last_budget_reset_at: null,
			last_budget_admission_class: null,
			next_fire_at: "2026-07-25T05:00:00.000Z",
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
