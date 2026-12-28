import {
	GOVERNED_LEARNING_SCHEDULES,
	GOVERNED_LEARNING_SKILL_SLUGS,
} from "@tedix/api-contract/utils/governed-learning";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { skillRuns } from "../../schema-pg/tables/skills";
import type { tediCronExecutions } from "../../schema-pg/tables/tedis";
import type {
	CronExecutionSummaryRow,
	CronFlywheelHealthEntry,
	GovernedLearningScheduleStateRow,
} from "./cron-executions";

export interface FlywheelAccess {
	tediId: string;
	orgId: string;
}

export const cronDarknessGraceFactor = 1.5;

/** Scheduled skill-workflow slug `platform-<name>-dogfood` → cron name. */
export function scheduledCronName(runs: typeof skillRuns) {
	return sql<string>`replace(replace(${runs.skillSlug}, 'platform-', ''), '-dogfood', '')`;
}

export function legacyCronScope(
	executions: typeof tediCronExecutions,
	access: FlywheelAccess,
) {
	return and(
		eq(executions.tediId, access.tediId),
		eq(executions.orgId, access.orgId),
		inArray(
			executions.cronName,
			GOVERNED_LEARNING_SCHEDULES.map((cron) => cron.name),
		),
	);
}

export function scheduledSkillRunScope(
	runs: typeof skillRuns,
	access: FlywheelAccess,
) {
	return and(
		eq(runs.tediId, access.tediId),
		eq(runs.organizationId, access.orgId),
		eq(runs.createdBy, "schedule"),
		inArray(runs.skillSlug, [...GOVERNED_LEARNING_SKILL_SLUGS]),
	);
}

interface CronHealthInputs {
	last: CronExecutionSummaryRow | undefined;
	executionsLast24h: number;
	schedule: GovernedLearningScheduleStateRow | undefined;
	disabled: boolean;
	nowMs: number;
}

export function buildCronHealthEntry(
	cron: (typeof GOVERNED_LEARNING_SCHEDULES)[number],
	{ last, executionsLast24h, schedule, disabled, nowMs }: CronHealthInputs,
): CronFlywheelHealthEntry {
	const lastExecutedAt = last?.startedAt ?? null;
	const lastSuccess =
		last === undefined || last.status === "running"
			? null
			: last.status === "success";

	let overdue = true;
	if (lastExecutedAt) {
		const elapsed = nowMs - new Date(lastExecutedAt).getTime();
		const expectedMs = cron.intervalHours * 60 * 60 * 1000;
		overdue = elapsed > expectedMs * cronDarknessGraceFactor;
	}
	const budgetBlockedAt = schedule?.lastBudgetBlockedAt ?? null;
	const budgetResetAt = schedule?.lastBudgetResetAt ?? null;
	const budgetAdmissionClass =
		schedule?.lastBudgetAdmissionClass === "background" ||
		schedule?.lastBudgetAdmissionClass === "governed_learning"
			? schedule.lastBudgetAdmissionClass
			: null;
	const budgetBlocked = budgetBlockedAt !== null;
	const state: CronFlywheelHealthEntry["state"] = disabled
		? "disabled"
		: budgetBlocked
			? "budget_blocked"
			: last?.status === "running"
				? "running"
				: last?.status === "failure"
					? "failed"
					: !last
						? "never_ran"
						: overdue
							? "overdue"
							: "healthy";

	return {
		name: cron.name,
		mechanism: last?.mechanism ?? null,
		lastRunId: last?.runId ?? null,
		lastExecutedAt,
		lastSuccess,
		executionsLast24h,
		expectedIntervalHours: cron.intervalHours,
		overdue: disabled ? false : overdue,
		state,
		budgetBlockedAt,
		budgetBlockedReason: schedule?.lastBudgetBlockedReason ?? null,
		budgetResetAt,
		budgetBlockActive: Boolean(
			budgetResetAt && new Date(budgetResetAt).getTime() > nowMs,
		),
		budgetAdmissionClass,
	};
}
