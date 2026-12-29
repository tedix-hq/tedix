import { and, asc, eq, gte, isNull, lte, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	skillEntries,
	skillRuns,
	skillSchedules,
} from "../../schema-pg/tables/skills";
import type { SkillSchedule } from "../../schema/cognitive";

export async function listDueSkillSchedules(
	db: DbClient,
	now: string,
	limit = 50,
): Promise<SkillSchedule[]> {
	return db
		.select()
		.from(skillSchedules)
		.where(
			and(
				eq(skillSchedules.enabled, true),
				lte(skillSchedules.nextFireAt, now),
				sql`exists (select 1 from ${skillEntries} where ${skillEntries.id} = ${skillSchedules.skillId} and ${skillEntries.organizationId} = ${skillSchedules.organizationId} and coalesce(${skillEntries.lifecycleState}, 'draft') <> 'archived')`,
			),
		)
		.orderBy(asc(skillSchedules.nextFireAt))
		.limit(Math.min(Math.max(limit, 1), 200));
}

/** Move a timer whose slot expired or left its local time, without inventing a run or erasing its history. */
export async function advanceSkillScheduleToSlot(
	db: DbClient,
	schedule: SkillSchedule,
	nextFireAt: string,
): Promise<void> {
	await db
		.update(skillSchedules)
		.set({ nextFireAt, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(skillSchedules.id, schedule.id),
				eq(skillSchedules.organizationId, schedule.organizationId),
				eq(skillSchedules.nextFireAt, schedule.nextFireAt),
			),
		);
}

export async function recordSkillScheduleDispatch(
	db: DbClient,
	input: {
		scheduleId: string;
		scheduledFireAt: string;
		nextFireAt: string;
		runId: string;
	},
): Promise<void> {
	await db
		.update(skillSchedules)
		.set({
			lastFireAt: input.scheduledFireAt,
			lastRunId: input.runId,
			lastError: null,
			lastBudgetBlockedAt: null,
			lastBudgetBlockedReason: null,
			lastBudgetResetAt: null,
			lastBudgetAdmissionClass: null,
			nextFireAt: input.nextFireAt,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(skillSchedules.id, input.scheduleId),
				eq(skillSchedules.nextFireAt, input.scheduledFireAt),
			),
		);
}

/** Advance the timer and write its skipped occurrence together. */
export async function recordPausedSkillScheduleSlot(
	db: DbClient,
	schedule: SkillSchedule,
	input: {
		nextFireAt: string;
		skillRevision: number;
		skillSlug: string | null;
		runtimeEnvironment: typeof skillRuns.$inferInsert.runtimeEnvironment;
		reason: string;
	},
): Promise<string | undefined> {
	const runId = crypto.randomUUID();
	const result = await db.get<{ id: string }>(sql`
		WITH advanced AS (
			UPDATE ${skillSchedules}
			SET next_fire_at = ${input.nextFireAt}, last_fire_at = ${schedule.nextFireAt},
				last_run_id = ${runId}, last_error = NULL, last_budget_blocked_at = NULL,
				last_budget_blocked_reason = NULL, last_budget_reset_at = NULL,
				last_budget_admission_class = NULL, updated_at = ${new Date().toISOString()}
			WHERE id = ${schedule.id} AND organization_id = ${schedule.organizationId}
				AND tedi_id = ${schedule.tediId} AND enabled
				AND next_fire_at = ${schedule.nextFireAt}
			RETURNING organization_id, skill_id, tedi_id, last_fire_at, params
		)
		INSERT INTO ${skillRuns} (
			id, workflow_instance_id, organization_id, skill_id, tedi_id, runtime_environment,
			status, skill_revision, skill_slug, created_by, completed_at, started_at, error, params
		)
		SELECT ${runId}, ${`skipped:${runId}`}, organization_id, skill_id, tedi_id,
			${input.runtimeEnvironment}, 'skipped', ${input.skillRevision}, ${input.skillSlug},
			'schedule', last_fire_at, last_fire_at, ${input.reason}, params
		FROM advanced
		RETURNING id
	`);
	return result?.id;
}

/**
 * Advance a schedule PAST the current occurrence WITHOUT dispatching a run,
 * because the owning tedi's background inference budget is exhausted for the
 * day (a dispatch would only be rejected at provider admission). Mirrors
 * {@link recordSkillScheduleDispatch}'s CAS on `nextFireAt` so a concurrent
 * scanner cannot double-advance, but records machine-readable budget state
 * separately from `lastError` and leaves `lastRunId` untouched. Advancing to
 * the next occurrence — rather than leaving the row due — is what makes the
 * suppression self-releasing: each subsequent occurrence re-probes the budget
 * and dispatches once the window resets.
 */
export async function recordSkillScheduleSuppressed(
	db: DbClient,
	input: {
		scheduleId: string;
		scheduledFireAt: string;
		nextFireAt: string;
		reason: string;
		resetAt: string;
		admissionClass: "background" | "governed_learning";
	},
): Promise<void> {
	await db
		.update(skillSchedules)
		.set({
			lastFireAt: input.scheduledFireAt,
			lastError: null,
			lastBudgetBlockedAt: input.scheduledFireAt,
			lastBudgetBlockedReason: input.reason.slice(0, 1_000),
			lastBudgetResetAt: input.resetAt,
			lastBudgetAdmissionClass: input.admissionClass,
			nextFireAt: input.nextFireAt,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(skillSchedules.id, input.scheduleId),
				eq(skillSchedules.nextFireAt, input.scheduledFireAt),
			),
		);
}

/** Enabled schedules that fired since `since` and whose latest scheduled run failed. */
export async function listSchedulesWithFailedLastRun(
	db: DbClient,
	since: string,
	limit = 50,
) {
	return db
		.select({
			schedule: skillSchedules,
			runError: skillRuns.error,
			runStartedAt: skillRuns.startedAt,
		})
		.from(skillSchedules)
		.innerJoin(
			skillRuns,
			and(
				eq(skillRuns.id, skillSchedules.lastRunId),
				eq(skillRuns.organizationId, skillSchedules.organizationId),
			),
		)
		.where(
			and(
				eq(skillSchedules.enabled, true),
				gte(skillSchedules.lastFireAt, since),
				eq(skillRuns.status, "failed"),
				eq(skillRuns.createdBy, "schedule"),
			),
		)
		.limit(Math.min(Math.max(limit, 1), 200));
}

/** Point the schedule at its retry run, unless another scan already did. */
export async function recordSkillScheduleRetry(
	db: DbClient,
	input: { scheduleId: string; failedRunId: string; runId: string },
): Promise<void> {
	await db
		.update(skillSchedules)
		.set({
			lastRunId: input.runId,
			lastError: null,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(skillSchedules.id, input.scheduleId),
				eq(skillSchedules.lastRunId, input.failedRunId),
			),
		);
}

export async function recordSkillScheduleError(
	db: DbClient,
	schedule: SkillSchedule,
	error: string,
	nextFireAt?: string,
): Promise<void> {
	await db
		.update(skillSchedules)
		.set({
			lastError: error.slice(0, 1_000),
			nextFireAt,
			lastBudgetBlockedAt: null,
			lastBudgetBlockedReason: null,
			lastBudgetResetAt: null,
			lastBudgetAdmissionClass: null,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(skillSchedules.id, schedule.id),
				eq(skillSchedules.organizationId, schedule.organizationId),
				eq(skillSchedules.enabled, schedule.enabled),
				eq(skillSchedules.nextFireAt, schedule.nextFireAt),
				schedule.updatedAt === null
					? isNull(skillSchedules.updatedAt)
					: eq(skillSchedules.updatedAt, schedule.updatedAt),
			),
		);
}
