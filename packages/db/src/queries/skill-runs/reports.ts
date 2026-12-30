import {
	and,
	asc,
	eq,
	getColumns,
	inArray,
	isNull,
	or,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import { skillRunReconcileOrder } from "../../schema/cognitive";
import { skillRuns, skillSchedules } from "../../schema-pg/tables/skills";
import { tediCallCosts as calls } from "../../schema-pg/tables/tedis";
import { workItems } from "../../schema-pg/tables/work";
import {
	effectiveCallCostsRelation,
	effectiveCostKnown,
	effectiveCostUsd,
} from "../billing/effective-call-costs";
import {
	pinnedWorkflowSource,
	skillRunEnvironmentCondition,
	type SkillRunRuntimeEnvironment,
	skillRunTimestamp,
} from "./shared";

import * as snapshots from "./snapshots";
import { booleanValue, likeText } from "../../core-store/pg-sql";

type SkillRun = typeof skillRuns.$inferSelect;

export async function getPinnedSkillWorkflowSource(
	db: DbClient,
	runId: string,
): Promise<string | null> {
	const [row] = await db
		.select({ source: pinnedWorkflowSource })
		.from(skillRuns)
		.where(eq(skillRuns.id, runId))
		.limit(1);
	return row?.source ?? null;
}

export async function getSkillRun(
	db: DbClient,
	runId: string,
	orgId: string,
	runtimeEnvironment: SkillRunRuntimeEnvironment,
): Promise<SkillRun | undefined> {
	const rows = await db
		.select({ ...getColumns(skillRuns), workflowSource: pinnedWorkflowSource })
		.from(skillRuns)
		.where(
			and(
				eq(skillRuns.id, runId),
				eq(skillRuns.organizationId, orgId),
				skillRunEnvironmentCondition(runtimeEnvironment),
			),
		)
		.limit(1);
	return rows[0];
}

/** Read the latest non-test result, or the recent timer fires, for each visible skill schedule. */
export async function listLatestSkillScheduleRunResults(
	db: DbQueryClient,
	organizationId: string,
	runtimeEnvironment: SkillRunRuntimeEnvironment,
	skillIds: string[],
	excludedProjectId?: string,
	scheduledRunLimit?: number,
) {
	if (skillIds.length === 0) return [];
	const params = sql`coalesce(${skillRuns.params}::text, '')`;
	const startedAt = sql`replace(${skillRuns.startedAt}, ' ', 'T')`;
	const ranked = db
		.select({
			id: skillRuns.id,
			skillId: skillRuns.skillId,
			status: skillRuns.status,
			startedAt: skillRuns.startedAt,
			createdBy: skillRuns.createdBy,
			skipReason: sql<
				string | null
			>`case when ${skillRuns.status} = 'skipped' then ${skillRuns.error} end`.as(
				"skip_reason",
			),
			at: sql<
				string | null
			>`coalesce(${skillRuns.completedAt}, ${skillRuns.startedAt})`.as(
				"result_at",
			),
			rank: sql<number>`row_number() over (
				partition by ${skillRuns.skillId}
				order by ${startedAt} DESC NULLS LAST, ${skillRuns.id} DESC
			)`.as("result_rank"),
		})
		.from(skillRuns)
		.innerJoin(
			skillSchedules,
			and(
				eq(skillSchedules.skillId, skillRuns.skillId),
				eq(skillSchedules.organizationId, skillRuns.organizationId),
				eq(skillSchedules.tediId, skillRuns.tediId),
			),
		)
		.where(
			and(
				eq(skillRuns.organizationId, organizationId),
				skillRunEnvironmentCondition(runtimeEnvironment),
				sql`${skillRuns.certification} IS NOT TRUE`,
				scheduledRunLimit === undefined
					? undefined
					: eq(skillRuns.createdBy, "schedule"),
				// bound-params: the skill ids from one ten-row page of schedules
				inArray(skillRuns.skillId, skillIds),
				excludedProjectId
					? sql`strpos(${params}, ${excludedProjectId}) = 0
						AND NOT EXISTS (
							SELECT 1 FROM ${workItems}
							WHERE ${workItems.orgId} = ${skillRuns.organizationId}
								AND ${workItems.projectId} = ${excludedProjectId}
								AND (${workItems.id} = ${skillRuns.workItemId}
									OR strpos(${params}, ${workItems.id}) > 0)
						)`
					: undefined,
			),
		)
		.as("ranked_skill_runs");
	return db
		.select({
			id: ranked.id,
			skillId: ranked.skillId,
			status: ranked.status,
			startedAt: ranked.startedAt,
			createdBy: ranked.createdBy,
			skipReason: ranked.skipReason,
			at: ranked.at,
		})
		.from(ranked)
		.where(sql`${ranked.rank} <= ${scheduledRunLimit ?? 1}`)
		.orderBy(asc(ranked.rank));
}

/** A run has a provider price only when all its retained receipts are priced. */
export async function listScheduledRunProviderCosts(
	db: DbQueryClient,
	organizationId: string,
	runIds: string[],
) {
	if (runIds.length === 0) return [];
	// This list is at most three runs for each of the ten skill schedules.
	const ids = sql.join(
		runIds.map((id) => sql`${id}`),
		sql`, `,
	);
	return db
		.select({
			runId: calls.runId,
			providerUsd: sql<number>`sum(${effectiveCostUsd})`.mapWith(Number),
		})
		.from(
			effectiveCallCostsRelation(undefined, { organizationId, runIds: ids }),
		)
		.where(eq(calls.orgId, organizationId))
		.groupBy(calls.runId)
		.having(sql`count(*) = count(case when ${effectiveCostKnown} then 1 end)`);
}

/** Attribute provider receipts by exact workflow run and organization, across restarts. */
export async function listScheduledWorkflowUsageBySkill(
	db: DbClient,
	params: {
		organizationId: string;
		runtimeEnvironment: SkillRunRuntimeEnvironment;
		tediId?: string;
		from: string;
		to: string;
		limit: number;
	},
) {
	const started = skillRunTimestamp(sql`${skillRuns.startedAt}`);
	const scheduled = db.$with("scheduled_workflow_runs").as(
		db
			.select({
				id: skillRuns.id,
				skillId: skillRuns.skillId,
				organizationId: skillRuns.organizationId,
			})
			.from(skillRuns)
			.where(
				and(
					eq(skillRuns.organizationId, params.organizationId),
					eq(skillRuns.runtimeEnvironment, params.runtimeEnvironment),
					eq(skillRuns.createdBy, "schedule"),
					or(
						isNull(skillRuns.certification),
						eq(skillRuns.certification, booleanValue(false)),
					),
					inArray(skillRuns.status, ["completed", "failed", "canceled"]),
					params.tediId ? eq(skillRuns.tediId, params.tediId) : undefined,
					sql`${started} >= ${skillRunTimestamp(sql`${params.from}`)}`,
					sql`${started} <= ${skillRunTimestamp(sql`${params.to}`)}`,
				),
			),
	);
	const perRun = db.$with("scheduled_workflow_usage").as(
		db
			.select({
				skillId: sql<string>`${scheduled.skillId}`.as("skill_id"),
				receipts: sql`count(${calls.id})`.as("receipt_count"),
				pricedReceipts:
					sql`count(case when ${effectiveCostKnown} then 1 end)`.as(
						"priced_receipt_count",
					),
				tokens: sql`sum(${calls.totalTokens})`.as("receipt_tokens"),
				knownCost:
					sql`sum(case when ${effectiveCostKnown} then ${effectiveCostUsd} end)`.as(
						"known_receipt_cost",
					),
			})
			.from(scheduled)
			.leftJoin(
				effectiveCallCostsRelation(undefined, {
					organizationId: params.organizationId,
					runIds: sql`select id from scheduled_workflow_runs`,
				}),
				and(
					eq(calls.runId, scheduled.id),
					eq(calls.orgId, scheduled.organizationId),
				),
			)
			.groupBy(scheduled.id, scheduled.skillId),
	);

	return db
		.with(scheduled, perRun)
		.select({
			skillId: perRun.skillId,
			runs: sql<number>`count(*)`.mapWith(Number).as("run_count"),
			pricedRuns:
				sql<number>`count(case when ${perRun.receipts} > 0 and ${perRun.receipts} = ${perRun.pricedReceipts} then 1 end)`
					.mapWith(Number)
					.as("priced_run_count"),
			unpricedRuns:
				sql<number>`count(case when ${perRun.receipts} > ${perRun.pricedReceipts} then 1 end)`
					.mapWith(Number)
					.as("unpriced_run_count"),
			runsWithoutReceipts:
				sql<number>`count(case when ${perRun.receipts} = 0 then 1 end)`
					.mapWith(Number)
					.as("run_count_without_receipts"),
			tokens: sql<number>`coalesce(sum(${perRun.tokens}), 0)`
				.mapWith(Number)
				.as("token_count"),
			knownSubtotalUsd: sql<number | null>`sum(${perRun.knownCost})`
				.mapWith(Number)
				.as("known_subtotal_usd"),
		})
		.from(perRun)
		.groupBy(perRun.skillId)
		.orderBy(sql`count(*) desc`, asc(perRun.skillId))
		.limit(params.limit);
}

export type SkillRunAwaitingReconcileResult = Pick<
	SkillRun,
	| "id"
	| "skillId"
	| "tediId"
	| "workflowInstanceId"
	| "organizationId"
	| "params"
	| "status"
	| "error"
	| "executionEpoch"
	| "restartRequestedAt"
	| "restartCommandId"
	| "startedAt"
>;

/**
 * The runs of one environment the reconciler has to look at, longest
 * unvisited first: unfinished runs, runs waiting for a restart, and runs that
 * failed before their workflow was created. Reads across organizations on
 * purpose; only the runtime's scheduled reconciler calls it.
 *
 * The condition and the order are the ones `idx_skill_runs_reconcile_pending`
 * is built on, so the read touches at most `limit` runs plus the few revoked
 * ones it skips, instead of every run the environment ever had.
 */
export async function listSkillRunsAwaitingReconcile(
	db: DbClient,
	runtimeEnvironment: SkillRunRuntimeEnvironment,
	limit: number,
): Promise<SkillRunAwaitingReconcileResult[]> {
	return db
		.select({
			id: skillRuns.id,
			skillId: skillRuns.skillId,
			tediId: skillRuns.tediId,
			workflowInstanceId: skillRuns.workflowInstanceId,
			organizationId: skillRuns.organizationId,
			params: skillRuns.params,
			status: skillRuns.status,
			error: skillRuns.error,
			executionEpoch: skillRuns.executionEpoch,
			restartRequestedAt: skillRuns.restartRequestedAt,
			restartCommandId: skillRuns.restartCommandId,
			startedAt: skillRuns.startedAt,
		})
		.from(skillRuns)
		.where(
			and(
				skillRunEnvironmentCondition(runtimeEnvironment),
				isNull(skillRuns.workflowRetiredAt),
				or(
					inArray(skillRuns.status, ["queued", "running", "paused"]),
					sql`${skillRuns.restartRequestedAt} IS NOT NULL`,
					and(
						eq(skillRuns.status, "failed"),
						or(
							likeText(skillRuns.error, "WORKFLOW_ADMISSION_CREATE_FAILED:%"),
							likeText(skillRuns.error, "WORKFLOW_ADMISSION_PENDING:%"),
						),
					),
				),
			),
		)
		.orderBy(asc(skillRunReconcileOrder), asc(skillRuns.startedAt))
		.limit(limit);
}

// Keep the existing reports API while snapshots owns the query implementations.
export type ReportedSkillRunRow = snapshots.ReportedSkillRunRow;
export type ListSkillRunSnapshotsOptions =
	snapshots.ListSkillRunSnapshotsOptions;
export type FailedSkillRunEventRow = snapshots.FailedSkillRunEventRow;

export function getLatestReportedSkillRun(
	db: DbClient,
	params: Parameters<typeof snapshots.getLatestReportedSkillRun>[1],
): Promise<ReportedSkillRunRow | undefined> {
	return snapshots.getLatestReportedSkillRun(db, params);
}

export function listSkillRunSnapshotsForSkill(
	db: DbClient,
	organizationId: string,
	skillId: string,
	runtimeEnvironment: SkillRunRuntimeEnvironment,
	options?: ListSkillRunSnapshotsOptions,
): Promise<SkillRun[]> {
	return snapshots.listSkillRunSnapshotsForSkill(
		db,
		organizationId,
		skillId,
		runtimeEnvironment,
		options,
	);
}

export function listFailedSkillRunEvents(
	db: DbClient,
	params: Parameters<typeof snapshots.listFailedSkillRunEvents>[1],
): Promise<FailedSkillRunEventRow[]> {
	return snapshots.listFailedSkillRunEvents(db, params);
}

export function getLatestFailedSkillRunPosition(
	db: DbClient,
	organizationId: string,
): Promise<{ at: string; id: string } | null> {
	return snapshots.getLatestFailedSkillRunPosition(db, organizationId);
}
