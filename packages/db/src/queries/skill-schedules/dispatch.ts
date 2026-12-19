import { and, asc, eq, gte, isNull, lte, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	type SkillEntry,
	type SkillSchedule,
	skillEntries as d1SkillEntries,
	skillRuns as d1SkillRuns,
	skillSchedules as d1SkillSchedules,
} from "../../schema/cognitive";

export async function listDueSkillSchedules(
	db: DbClient,
	now: string,
	limit = 50,
): Promise<SkillSchedule[]> {
	const skillEntries = coreTable(db, d1SkillEntries);
	const skillSchedules = coreTable(db, d1SkillSchedules);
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

/** Move a legacy timer to its local slot without inventing a run or erasing its history. */
export async function advanceSkillScheduleToSlot(
	db: DbClient,
	schedule: SkillSchedule,
	nextFireAt: string,
): Promise<void> {
	const skillSchedules = coreTable(db, d1SkillSchedules);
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

/** Only migrate the exact generated guard, fenced against concurrent skill edits. */
export async function migrateFactorySlotGuard(
	db: DbClient,
	skill: Pick<SkillEntry, "id" | "organizationId" | "revision" | "files">,
	files: NonNullable<SkillEntry["files"]>,
): Promise<boolean> {
	const skillEntries = coreTable(db, d1SkillEntries);
	const applied = await db
		.update(skillEntries)
		.set({
			files,
			revision: skill.revision + 1,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(skillEntries.id, skill.id),
				eq(skillEntries.organizationId, skill.organizationId),
				eq(skillEntries.revision, skill.revision),
				eq(skillEntries.files, skill.files!),
			),
		)
		.returning({ id: skillEntries.id });
	return applied.length === 1;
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
	const skillSchedules = coreTable(db, d1SkillSchedules);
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
	const skillSchedules = coreTable(db, d1SkillSchedules);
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
	const skillRuns = coreTable(db, d1SkillRuns);
	const skillSchedules = coreTable(db, d1SkillSchedules);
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
	const skillSchedules = coreTable(db, d1SkillSchedules);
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
	const skillSchedules = coreTable(db, d1SkillSchedules);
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
