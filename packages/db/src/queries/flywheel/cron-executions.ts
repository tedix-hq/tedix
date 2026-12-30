import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	GOVERNED_LEARNING_SCHEDULES,
	GOVERNED_LEARNING_SKILL_SLUGS,
} from "@tedix/api-contract/utils/governed-learning";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	skillEntries,
	skillRuns,
	skillSchedules,
} from "../../schema-pg/tables/skills";
import { tediCronExecutions } from "../../schema-pg/tables/tedis";
import { batchNonEmpty } from "../../utils/batch";

import {
	buildCronHealthEntry,
	cronDarknessGraceFactor,
	type FlywheelAccess,
	legacyCronScope,
	scheduledCronName,
	scheduledSkillRunScope,
} from "./cron-execution-helpers";

export interface CronExecutionSummaryRow {
	cronName: string;
	status: string;
	startedAt: string;
	finishedAt: string | null;
	mechanism?: "legacy_cron" | "scheduled_skill_workflow";
	runId?: string | null;
}

export interface CronExecutionCountRow {
	cronName: string;
	cnt: number;
}

/**
 * Cognitive-loop names and expected intervals for explicitly configured
 * templates or skill schedules. These are health categories, not defaults.
 */
export const EXPECTED_COGNITIVE_CRONS = GOVERNED_LEARNING_SCHEDULES;
export const COGNITIVE_SKILL_SLUGS = GOVERNED_LEARNING_SKILL_SLUGS;

/** Grace multiplier over a cron's expected interval before it counts as dark. */
export const CRON_DARKNESS_GRACE_FACTOR = cronDarknessGraceFactor;

export interface CronExecutionStartStamp {
	fireKey: string;
	cronName: string;
	runId?: string | null;
	/** ISO 8601 dispatch time. */
	startedAt: string;
}

export interface CronExecutionFinishStamp {
	fireKey: string;
	cronName: string;
	runId?: string | null;
	/** ISO 8601 dispatch time — used only when the start stamp was lost. */
	startedAt: string;
	/** ISO 8601 settle time. */
	finishedAt: string;
	status: "success" | "failure";
	transitions?: Record<string, JsonValue> | null;
	error?: string | null;
}

/**
 * Stamp a cron fire as `running`. Upserts on (tediId, fireKey) so an alarm
 * re-fire of the same schedule slot resets the row instead of duplicating.
 */
export async function recordCronExecutionStart(
	db: DbClient,
	access: FlywheelAccess,
	stamp: CronExecutionStartStamp,
): Promise<void> {
	await db
		.insert(tediCronExecutions)
		.values({
			id: crypto.randomUUID(),
			tediId: access.tediId,
			orgId: access.orgId,
			cronName: stamp.cronName,
			fireKey: stamp.fireKey,
			runId: stamp.runId ?? null,
			status: "running",
			startedAt: stamp.startedAt,
		})
		.onConflictDoUpdate({
			target: [tediCronExecutions.tediId, tediCronExecutions.fireKey],
			set: {
				cronName: stamp.cronName,
				runId: stamp.runId ?? null,
				status: "running",
				startedAt: stamp.startedAt,
				finishedAt: null,
				transitions: null,
				error: null,
			},
		});
}

/**
 * Seal a cron fire terminal (`success`/`failure`) with its transitions
 * summary. Upserts so a finish whose start stamp was lost (e.g. a transient
 * API outage at dispatch) still lands as a complete record.
 */
export async function recordCronExecutionFinish(
	db: DbClient,
	access: FlywheelAccess,
	stamp: CronExecutionFinishStamp,
): Promise<void> {
	await db
		.insert(tediCronExecutions)
		.values({
			id: crypto.randomUUID(),
			tediId: access.tediId,
			orgId: access.orgId,
			cronName: stamp.cronName,
			fireKey: stamp.fireKey,
			runId: stamp.runId ?? null,
			status: stamp.status,
			startedAt: stamp.startedAt,
			finishedAt: stamp.finishedAt,
			transitions: stamp.transitions ?? null,
			error: stamp.error ?? null,
		})
		.onConflictDoUpdate({
			target: [tediCronExecutions.tediId, tediCronExecutions.fireKey],
			set: {
				status: stamp.status,
				finishedAt: stamp.finishedAt,
				transitions: stamp.transitions ?? null,
				error: stamp.error ?? null,
				...(stamp.runId ? { runId: stamp.runId } : {}),
			},
		});
}

/** Newest recorded fire of each named schedule. One index seek per name. */
export async function listLatestNamedTediCronResults(
	db: DbClient,
	access: FlywheelAccess,
	schedules: { name: string; scheduleId?: string }[],
	limitPerSchedule = 1,
) {
	if (schedules.length === 0) return [];
	const results = await db.batch(
		batchNonEmpty(
			schedules.map(({ name, scheduleId }) =>
				db
					.select({
						name: tediCronExecutions.cronName,
						runId: tediCronExecutions.runId,
						status: tediCronExecutions.status,
						startedAt: tediCronExecutions.startedAt,
						finishedAt: tediCronExecutions.finishedAt,
					})
					.from(tediCronExecutions)
					.where(
						and(
							eq(tediCronExecutions.orgId, access.orgId),
							eq(tediCronExecutions.tediId, access.tediId),
							eq(tediCronExecutions.cronName, name),
							scheduleId
								? sql`starts_with(${tediCronExecutions.fireKey}, ${`cron:${scheduleId}:`})`
								: undefined,
						),
					)
					.orderBy(
						desc(tediCronExecutions.startedAt),
						desc(tediCronExecutions.id),
					)
					.limit(limitPerSchedule),
			),
		),
	);
	return results.map((runs, i) => ({ schedule: schedules[i]!, runs }));
}

/**
 * Latest execution per cron name across both legacy cron stamps and scheduled
 * skill runs. Ranks rows per cronName by startedAt DESC NULLS LAST so status,
 * finishedAt, mechanism, and runId come from the winning row.
 */
export async function getLatestCronExecutions(
	db: DbClient,
	access: FlywheelAccess,
): Promise<CronExecutionSummaryRow[]> {
	const executions = db.$with("executions").as(
		db
			.select({
				cronName: sql<string>`${tediCronExecutions.cronName}`.as("cronName"),
				status: sql<string>`${tediCronExecutions.status}`.as("status"),
				startedAt: sql<string>`${tediCronExecutions.startedAt}`.as("startedAt"),
				finishedAt: sql<string | null>`${tediCronExecutions.finishedAt}`.as(
					"finishedAt",
				),
				mechanism: sql<CronExecutionSummaryRow["mechanism"]>`'legacy_cron'`.as(
					"mechanism",
				),
				runId: sql<string | null>`${tediCronExecutions.runId}`.as("runId"),
			})
			.from(tediCronExecutions)
			.where(legacyCronScope(tediCronExecutions, access))
			.unionAll(
				db
					.select({
						cronName: scheduledCronName(skillRuns).as("cronName"),
						status: sql<string>`CASE
						WHEN ${skillRuns.status} = 'completed' THEN 'success'
						WHEN ${skillRuns.status} IN ('failed', 'canceled') THEN 'failure'
						ELSE 'running'
					END`.as("status"),
						startedAt: sql<string>`${skillRuns.startedAt}`.as("startedAt"),
						finishedAt: sql<string | null>`${skillRuns.completedAt}`.as(
							"finishedAt",
						),
						mechanism: sql<
							CronExecutionSummaryRow["mechanism"]
						>`'scheduled_skill_workflow'`.as("mechanism"),
						runId: sql<string | null>`${skillRuns.id}`.as("runId"),
					})
					.from(skillRuns)
					.where(scheduledSkillRunScope(skillRuns, access)),
			),
	);
	const ranked = db.$with("latest_executions").as(
		db
			.select({
				cronName: executions.cronName,
				status: executions.status,
				startedAt: executions.startedAt,
				finishedAt: executions.finishedAt,
				mechanism: executions.mechanism,
				runId: executions.runId,
				rank: sql<number>`row_number() OVER (PARTITION BY ${executions.cronName} ORDER BY ${executions.startedAt} DESC NULLS LAST)`.as(
					"latestRank",
				),
			})
			.from(executions),
	);
	return db
		.with(executions, ranked)
		.select({
			cronName: ranked.cronName,
			status: ranked.status,
			startedAt: ranked.startedAt,
			finishedAt: ranked.finishedAt,
			mechanism: ranked.mechanism,
			runId: ranked.runId,
		})
		.from(ranked)
		.where(eq(ranked.rank, 1));
}

/** Count executions per cron name since the given ISO timestamp. */
export async function getCronExecutionCounts(
	db: DbClient,
	access: FlywheelAccess,
	since: string,
): Promise<CronExecutionCountRow[]> {
	const executions = db.$with("executions").as(
		db
			.select({
				cronName: sql<string>`${tediCronExecutions.cronName}`.as("cronName"),
				startedAt: sql<string>`${tediCronExecutions.startedAt}`.as("startedAt"),
			})
			.from(tediCronExecutions)
			.where(legacyCronScope(tediCronExecutions, access))
			.unionAll(
				db
					.select({
						cronName: scheduledCronName(skillRuns).as("cronName"),
						startedAt: sql<string>`${skillRuns.startedAt}`.as("startedAt"),
					})
					.from(skillRuns)
					.where(scheduledSkillRunScope(skillRuns, access)),
			),
	);
	return db
		.with(executions)
		.select({
			cronName: executions.cronName,
			cnt: sql<number>`count(*)`.mapWith(Number).as("cnt"),
		})
		.from(executions)
		.where(gte(executions.startedAt, since))
		.groupBy(executions.cronName);
}

export interface CronFlywheelHealthEntry {
	name: string;
	mechanism: "legacy_cron" | "scheduled_skill_workflow" | null;
	lastRunId: string | null;
	lastExecutedAt: string | null;
	lastSuccess: boolean | null;
	executionsLast24h: number;
	expectedIntervalHours: number;
	overdue: boolean;
	state:
		| "healthy"
		| "disabled"
		| "running"
		| "failed"
		| "overdue"
		| "never_ran"
		| "budget_blocked";
	budgetBlockedAt: string | null;
	budgetBlockedReason: string | null;
	budgetResetAt: string | null;
	budgetBlockActive: boolean;
	budgetAdmissionClass: "background" | "governed_learning" | null;
}

export interface GovernedLearningScheduleStateRow {
	cronName: string;
	enabled: boolean | number;
	lastBudgetBlockedAt: string | null;
	lastBudgetBlockedReason: string | null;
	lastBudgetResetAt: string | null;
	lastBudgetAdmissionClass: string | null;
}

/** Latest canonical schedule budget state for the six governed-learning loops. */
export async function getGovernedLearningScheduleStates(
	db: DbClient,
	access: FlywheelAccess,
): Promise<GovernedLearningScheduleStateRow[]> {
	return db
		.select({
			cronName:
				sql<string>`replace(replace(${skillEntries.slug}, 'platform-', ''), '-dogfood', '')`.as(
					"cronName",
				),
			enabled: skillSchedules.enabled,
			lastBudgetBlockedAt: skillSchedules.lastBudgetBlockedAt,
			lastBudgetBlockedReason: skillSchedules.lastBudgetBlockedReason,
			lastBudgetResetAt: skillSchedules.lastBudgetResetAt,
			lastBudgetAdmissionClass: sql<
				string | null
			>`${skillSchedules.lastBudgetAdmissionClass}`.as(
				"lastBudgetAdmissionClass",
			),
		})
		.from(skillSchedules)
		.innerJoin(
			skillEntries,
			and(
				eq(skillEntries.id, skillSchedules.skillId),
				eq(skillEntries.organizationId, skillSchedules.organizationId),
			),
		)
		.where(
			and(
				eq(skillSchedules.tediId, access.tediId),
				eq(skillSchedules.organizationId, access.orgId),
				inArray(skillEntries.slug, [...COGNITIVE_SKILL_SLUGS]),
			),
		);
}

/**
 * Pure projection of the execution ledger onto the six expected cognitive
 * crons: exact name matching, `lastSuccess: null` while a fire is still
 * running (or never fired), overdue past CRON_DARKNESS_GRACE_FACTOR× the
 * expected interval.
 */
export function buildCronFlywheelHealth(
	latest: CronExecutionSummaryRow[],
	counts: CronExecutionCountRow[],
	nowMs: number,
	scheduleStates: GovernedLearningScheduleStateRow[] = [],
	enabledCronNames?: ReadonlySet<string>,
): CronFlywheelHealthEntry[] {
	const latestByName = new Map(latest.map((row) => [row.cronName, row]));
	const countByName = new Map(counts.map((row) => [row.cronName, row.cnt]));
	const scheduleByName = new Map(
		scheduleStates.map((row) => [row.cronName, row]),
	);

	return EXPECTED_COGNITIVE_CRONS.map((cron) =>
		buildCronHealthEntry(cron, {
			last: latestByName.get(cron.name),
			executionsLast24h: countByName.get(cron.name) ?? 0,
			schedule: scheduleByName.get(cron.name),
			disabled:
				enabledCronNames !== undefined && !enabledCronNames.has(cron.name),
			nowMs,
		}),
	);
}
