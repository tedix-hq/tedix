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
import { coreTable } from "../../core-store/client";
import { booleanValue, coreStore, likeText } from "../../core-store/dialect";
import {
	type SkillRun,
	skillRunAwaitingReconcile,
	skillRunReconcileOrder,
	skillRuns as d1SkillRuns,
} from "../../schema/cognitive";
import { tediCallCosts as d1TediCallCosts } from "../../schema/tedi-usage";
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

export async function getPinnedSkillWorkflowSource(
	db: DbClient,
	runId: string,
): Promise<string | null> {
	const skillRuns = coreTable(db, d1SkillRuns);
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
	const skillRuns = coreTable(db, d1SkillRuns);
	const rows = await db
		.select({ ...getColumns(skillRuns), workflowSource: pinnedWorkflowSource })
		.from(skillRuns)
		.where(
			and(
				eq(skillRuns.id, runId),
				eq(skillRuns.organizationId, orgId),
				skillRunEnvironmentCondition(db, runtimeEnvironment),
			),
		)
		.limit(1);
	return rows[0];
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
	const runs = coreTable(db, d1SkillRuns);
	const calls = coreTable(db, d1TediCallCosts);
	const started = skillRunTimestamp(db, sql`${runs.startedAt}`);
	const scheduled = db.$with("scheduled_workflow_runs").as(
		db
			.select({
				id: runs.id,
				skillId: runs.skillId,
				organizationId: runs.organizationId,
			})
			.from(runs)
			.where(
				and(
					eq(runs.organizationId, params.organizationId),
					eq(runs.runtimeEnvironment, params.runtimeEnvironment),
					eq(runs.createdBy, "schedule"),
					or(
						isNull(runs.certification),
						eq(runs.certification, booleanValue(db, false)),
					),
					inArray(runs.status, ["completed", "failed", "canceled"]),
					params.tediId ? eq(runs.tediId, params.tediId) : undefined,
					sql`${started} >= ${skillRunTimestamp(db, sql`${params.from}`)}`,
					sql`${started} <= ${skillRunTimestamp(db, sql`${params.to}`)}`,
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
				effectiveCallCostsRelation(undefined, db, {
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
	const skillRuns = coreTable(db, d1SkillRuns);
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
				skillRunEnvironmentCondition(db, runtimeEnvironment),
				coreStore(db) === "d1"
					? skillRunAwaitingReconcile
					: and(
							isNull(skillRuns.workflowRetiredAt),
							or(
								inArray(skillRuns.status, ["queued", "running", "paused"]),
								sql`${skillRuns.restartRequestedAt} IS NOT NULL`,
								and(
									eq(skillRuns.status, "failed"),
									or(
										likeText(
											db,
											skillRuns.error,
											"WORKFLOW_ADMISSION_CREATE_FAILED:%",
										),
										likeText(
											db,
											skillRuns.error,
											"WORKFLOW_ADMISSION_PENDING:%",
										),
									),
								),
							),
						),
				sql`coalesce(${skillRuns.error}, '') <> 'REVOKED'`,
				coreStore(db) === "postgres"
					? sql`left(coalesce(${skillRuns.error}, ''), 8) <> 'REVOKED:'`
					: sql`coalesce(${skillRuns.error}, '') NOT GLOB 'REVOKED:*'`,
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
