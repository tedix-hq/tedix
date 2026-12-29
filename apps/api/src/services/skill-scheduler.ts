import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { coreDb } from "@tedix/db/core-store/scope";
import { isPlatformSkillFailure } from "@tedix/db/queries/skill-failure-signals";
import {
	listDueSkillSchedules,
	listSchedulesWithFailedLastRun,
	recordSkillScheduleError,
} from "@tedix/db/queries/skill-schedules/dispatch";
import type { SkillSchedule } from "@tedix/db/schema/cognitive";
import {
	admitScheduledRun,
	PermanentScheduleAdmissionError,
	type ScheduledBudgetSuppression,
} from "./skill-schedule-admission";
import { makeTediBudgetProbe } from "./skill-schedule-budget";

export type SkillScheduleScanResult = {
	observedAt: string;
	due: number;
	dispatched: number;
	deduplicated: number;
	failed: number;
	suppressed: number;
	rescheduled: number;
	runs: Array<{
		scheduleId: string;
		skillId: string;
		runId?: string;
		status:
			| "dispatched"
			| "deduplicated"
			| "failed"
			| "suppressed"
			| "skipped"
			| "rescheduled";
		error?: string;
		budget?: ScheduledBudgetSuppression;
	}>;
};

function scheduledSkillWorkflowIdempotencyKey(
	skillId: string,
	scheduledFireAt: string,
): string {
	return `skill-schedule:${skillId}:${scheduledFireAt}`;
}

/**
 * Minutes after the scheduled fire at which a run that failed on a platform
 * outage is dispatched again. Database outages on 9–11 Nov 2026 lasted up to
 * an hour, so the gaps double: 10, 20, 40 and 80 minutes.
 */
const OUTAGE_RETRY_OFFSETS_MINUTES = [10, 30, 70, 150] as const;
const OUTAGE_RETRY_WINDOW_MS = 3 * 60 * 60 * 1000;

function parseRunTime(value: string | null): number | null {
	if (!value) return null;
	const ms = Date.parse(
		/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`,
	);
	return Number.isFinite(ms) ? ms : null;
}

/** When to try a failed scheduled run again, or null when it should stay failed. */
function nextOutageRetry(input: {
	scheduledFireAt: string;
	failedRunStartedAt: string | null;
	error: string | null;
}): { offsetMinutes: number; dueAt: number } | null {
	if (!isPlatformSkillFailure(input.error)) return null;
	const fireAt = Date.parse(input.scheduledFireAt);
	if (!Number.isFinite(fireAt)) return null;
	const startedAt = parseRunTime(input.failedRunStartedAt) ?? fireAt;
	const elapsedMinutes = (startedAt - fireAt) / 60_000;
	const offsetMinutes = OUTAGE_RETRY_OFFSETS_MINUTES.find(
		(offset) => offset > elapsedMinutes + 1,
	);
	if (offsetMinutes === undefined) return null;
	return { offsetMinutes, dueAt: fireAt + offsetMinutes * 60_000 };
}

export async function dispatchDueSkillSchedules(
	env: CloudflareEnv,
	scheduledTime: number,
): Promise<SkillScheduleScanResult> {
	const db = coreDb(env);
	const observedAt = new Date(scheduledTime).toISOString();
	const due = await listDueSkillSchedules(db, observedAt, 50);
	const result: SkillScheduleScanResult = {
		observedAt,
		due: due.length,
		dispatched: 0,
		deduplicated: 0,
		failed: 0,
		suppressed: 0,
		rescheduled: 0,
		runs: [],
	};
	const runtime = env.SKILL_RUNTIME;
	if (!runtime) {
		throw new Error("SKILL_RUNTIME service binding is unavailable");
	}
	const runtimeEnv = { ...env, SKILL_RUNTIME: runtime };
	const budgetProbe = await makeTediBudgetProbe(env, db);

	const attempts: Array<{
		schedule: SkillSchedule;
		idempotencyKey: string;
		retryOf?: string;
	}> = due.map((schedule) => ({
		schedule,
		idempotencyKey: scheduledSkillWorkflowIdempotencyKey(
			schedule.skillId,
			schedule.nextFireAt,
		),
	}));
	// A scheduled run that failed because the platform was down is tried again
	// from the same fire, so a short outage does not cost the whole day.
	const failedRuns = await listSchedulesWithFailedLastRun(
		db,
		new Date(scheduledTime - OUTAGE_RETRY_WINDOW_MS).toISOString(),
	);
	for (const failed of failedRuns) {
		const fireAt = failed.schedule.lastFireAt;
		const failedRunId = failed.schedule.lastRunId;
		if (!fireAt || !failedRunId) continue;
		const retry = nextOutageRetry({
			scheduledFireAt: fireAt,
			failedRunStartedAt: failed.runStartedAt,
			error: failed.runError,
		});
		if (!retry || retry.dueAt > scheduledTime) continue;
		result.due++;
		attempts.push({
			schedule: failed.schedule,
			idempotencyKey: `${scheduledSkillWorkflowIdempotencyKey(failed.schedule.skillId, fireAt)}:outage-retry-${retry.offsetMinutes}`,
			retryOf: failedRunId,
		});
	}

	for (const attempt of attempts) {
		const { schedule } = attempt;
		try {
			const admitted = await admitScheduledRun(runtimeEnv, db, schedule, {
				observedAt,
				scheduledTime,
				idempotencyKey: attempt.idempotencyKey,
				retryOf: attempt.retryOf,
				budgetProbe,
			});
			if (admitted.status === "rescheduled") {
				result.rescheduled++;
				result.runs.push({
					scheduleId: schedule.id,
					skillId: schedule.skillId,
					status: "rescheduled",
				});
				continue;
			}
			if (admitted.status === "suppressed") {
				result.suppressed++;
				result.runs.push({
					scheduleId: schedule.id,
					skillId: schedule.skillId,
					status: "suppressed",
					error: admitted.error,
					...(admitted.budget ? { budget: admitted.budget } : {}),
				});
				continue;
			}
			if (admitted.status === "skipped") result.suppressed++;
			else if (admitted.status === "deduplicated") result.deduplicated++;
			else result.dispatched++;
			result.runs.push({
				scheduleId: schedule.id,
				skillId: schedule.skillId,
				runId: admitted.runId,
				status: admitted.status,
				...(admitted.status === "skipped" ? { error: admitted.error } : {}),
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			result.failed++;
			result.runs.push({
				scheduleId: schedule.id,
				skillId: schedule.skillId,
				status: "failed",
				error: message,
			});
			try {
				// Skip the backlog for permanent errors. An outage retry must
				// leave the next regular occurrence where the original run put it.
				const nextFireAt =
					error instanceof PermanentScheduleAdmissionError && !attempt.retryOf
						? nextSkillScheduleFireAt(
								schedule.cron,
								scheduledTime,
								error.runsAt,
							)
						: undefined;
				await recordSkillScheduleError(db, schedule, message, nextFireAt);
			} catch (recordError) {
				console.warn("[skill-scheduler] schedule failure not recorded", {
					scheduleId: schedule.id,
					error: recordError instanceof Error ? recordError.name : "unknown",
				});
			}
		}
	}
	return result;
}
