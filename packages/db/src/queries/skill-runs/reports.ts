import {
	and,
	asc,
	desc,
	eq,
	getColumns,
	inArray,
	isNull,
	or,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	booleanValue,
	coreStore,
	jsonRead,
	likeText,
} from "../../core-store/dialect";
import {
	type SkillRun,
	type SkillRunStatus,
	skillRunAwaitingReconcile,
	skillRunReconcileOrder,
	skillRuns as d1SkillRuns,
} from "../../schema/cognitive";
import { tediCallCosts as d1TediCallCosts } from "../../schema/tedi-usage";
import {
	effectiveCallCostsRelation,
	effectiveCostKnown,
	effectiveCostUsd,
} from "../billing/provider-cost-evidence";
import {
	boundedRunLimit,
	skillRunEnvironmentCondition,
	type SkillRunRuntimeEnvironment,
	skillRunTimestamp,
} from "./shared";

// Explicit qualifiers survive Drizzle's single-table projection normalization.
const pinnedWorkflowSource = sql<
	string | null
>`coalesce("skill_runs"."workflow_source", (
	select "source"."workflow_source" from "skill_workflow_sources" as "source"
	where "source"."skill_id" = "skill_runs"."skill_id"
	and "source"."sha256" = "skill_runs"."workflow_source_hash"
))`;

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

export interface ReportedSkillRunRow {
	id: string;
	executionEpoch: number;
	status: SkillRunStatus;
	startedAt: string | null;
	completedAt: string | null;
	cards: number | null;
	summary: string | null;
	error: string | null;
}

/**
 * The latest finished run of a skill that did work, for a one-line "last run"
 * report. Runs whose result status is one of `skippedResultStatuses` (a
 * scheduled workflow that stopped because the fire was not one of its local
 * times) are left out. Only the bounded `cards`, `summary` and error head are
 * read, never the whole result.
 */
export async function getLatestReportedSkillRun(
	db: DbClient,
	params: {
		organizationId: string;
		skillId: string;
		runtimeEnvironment: SkillRunRuntimeEnvironment;
		skippedResultStatuses: readonly string[];
	},
): Promise<ReportedSkillRunRow | undefined> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const resultStatus = sql`coalesce(${jsonRead(db, skillRuns.result, ["status"])}, '')`;
	const [row] = await db
		.select({
			id: skillRuns.id,
			executionEpoch: skillRuns.executionEpoch,
			status: skillRuns.status,
			startedAt: skillRuns.startedAt,
			completedAt: skillRuns.completedAt,
			cards: (coreStore(db) === "postgres"
				? sql<
						number | null
					>`CASE WHEN ${jsonRead(db, skillRuns.result, ["cards"], "number")} = trunc(${jsonRead(db, skillRuns.result, ["cards"], "number")}) THEN ${jsonRead(db, skillRuns.result, ["cards"], "number")} END`.mapWith(
						Number,
					)
				: sql<number | null>`case
				when json_type(${skillRuns.result}, '$.cards') = 'integer'
				then json_extract(${skillRuns.result}, '$.cards')
				else null
			end`
			).as("reported_cards"),
			summary: (coreStore(db) === "postgres"
				? sql<
						string | null
					>`CASE WHEN jsonb_typeof(${jsonRead(db, skillRuns.result, ["summary"], "json")}) = 'string' THEN substr(${jsonRead(db, skillRuns.result, ["summary"])}, 1, 600) END`
				: sql<string | null>`case
				when json_type(${skillRuns.result}, '$.summary') = 'text'
				then substr(json_extract(${skillRuns.result}, '$.summary'), 1, 600)
				else null
			end`
			).as("reported_summary"),
			error: sql<string | null>`substr(${skillRuns.error}, 1, 600)`.as(
				"reported_error",
			),
		})
		.from(skillRuns)
		.where(
			and(
				eq(skillRuns.organizationId, params.organizationId),
				eq(skillRuns.skillId, params.skillId),
				skillRunEnvironmentCondition(db, params.runtimeEnvironment),
				inArray(skillRuns.status, ["completed", "failed"]),
				...(params.skippedResultStatuses.length > 0
					? [
							sql`NOT (${anyIds(db, resultStatus, params.skippedResultStatuses)})`,
						]
					: []),
			),
		)
		.orderBy(
			desc(sql`coalesce(${skillRuns.completedAt}, ${skillRuns.startedAt})`),
			desc(skillRuns.id),
		)
		.limit(1);
	return row;
}

export interface ListSkillRunSnapshotsOptions {
	limit?: number;
	tediId?: string;
	status?: SkillRunStatus;
}

/**
 * Read run-pinned workflow snapshots for revision inspection.
 *
 * These are observed/executed revisions, not a general skill edit history:
 * a row exists only after a workflow was dispatched. Organization scope is
 * mandatory because the pinned source and SKILL.md may contain tenant data.
 */
export async function listSkillRunSnapshotsForSkill(
	db: DbClient,
	organizationId: string,
	skillId: string,
	runtimeEnvironment: SkillRunRuntimeEnvironment,
	options?: ListSkillRunSnapshotsOptions,
): Promise<SkillRun[]> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const conditions = [
		eq(skillRuns.organizationId, organizationId),
		eq(skillRuns.skillId, skillId),
		skillRunEnvironmentCondition(db, runtimeEnvironment),
	];
	if (options?.tediId) conditions.push(eq(skillRuns.tediId, options.tediId));
	if (options?.status) conditions.push(eq(skillRuns.status, options.status));

	return db
		.select({ ...getColumns(skillRuns), workflowSource: pinnedWorkflowSource })
		.from(skillRuns)
		.where(and(...conditions))
		.orderBy(desc(skillRuns.startedAt))
		.limit(boundedRunLimit(options?.limit, 100));
}

export type FailedSkillRunEventRow = Pick<
	SkillRun,
	"id" | "skillId" | "tediId" | "workItemId" | "executionEpoch"
> & {
	completedAt: string;
	errorClass: "admission" | "execution";
};

/**
 * Org-scoped ascending keyset read of failed runs, projected as the
 * `skill.run.failed` MCP event. Only a coarse error class leaves this query;
 * the stored error message and stack never do.
 */
export async function listFailedSkillRunEvents(
	db: DbClient,
	p: {
		organizationId: string;
		after: { at: string; id: string } | null;
		tediId?: string;
		skillId?: string;
		limit: number;
	},
): Promise<FailedSkillRunEventRow[]> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const rows = await db
		.select({
			id: skillRuns.id,
			skillId: skillRuns.skillId,
			tediId: skillRuns.tediId,
			workItemId: skillRuns.workItemId,
			executionEpoch: skillRuns.executionEpoch,
			completedAt: skillRuns.completedAt,
			errorClass: sql<
				"admission" | "execution"
			>`CASE WHEN substr(coalesce(${skillRuns.error}, ''), 1, 19) = 'WORKFLOW_ADMISSION_' THEN 'admission' ELSE 'execution' END`.as(
				"error_class",
			),
		})
		.from(skillRuns)
		.where(
			and(
				eq(skillRuns.organizationId, p.organizationId),
				eq(skillRuns.status, "failed"),
				sql`${skillRuns.completedAt} IS NOT NULL`,
				p.tediId ? eq(skillRuns.tediId, p.tediId) : undefined,
				p.skillId ? eq(skillRuns.skillId, p.skillId) : undefined,
				p.after
					? sql`(${skillRuns.completedAt}>${p.after.at} OR (${skillRuns.completedAt}=${p.after.at} AND ${skillRuns.id}>${p.after.id}))`
					: undefined,
			),
		)
		.orderBy(asc(skillRuns.completedAt), asc(skillRuns.id))
		.limit(p.limit);
	return rows.map((row) => ({ ...row, completedAt: row.completedAt ?? "" }));
}

/** Newest failed-run position in the org, used to poll "from now". */
export async function getLatestFailedSkillRunPosition(
	db: DbClient,
	organizationId: string,
): Promise<{ at: string; id: string } | null> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const [row] = await db
		.select({ at: skillRuns.completedAt, id: skillRuns.id })
		.from(skillRuns)
		.where(
			and(
				eq(skillRuns.organizationId, organizationId),
				eq(skillRuns.status, "failed"),
				sql`${skillRuns.completedAt} IS NOT NULL`,
			),
		)
		.orderBy(desc(skillRuns.completedAt), desc(skillRuns.id))
		.limit(1);
	return row?.at ? { at: row.at, id: row.id } : null;
}
