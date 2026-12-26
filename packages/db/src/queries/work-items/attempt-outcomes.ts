/**
 * The durable per-Attempt outcome record used by routing learning.
 *
 * Every settlement path that moves an Attempt to a terminal state — an
 * executor-settled result, an admission that reaps a timed-out lease, or the
 * standalone expiry sweep — appends `buildAttemptOutcomeInsert` to the same
 * D1 batch that flipped the Attempt. The insert-select is fenced to the exact
 * version, state and finished-at the batch writes, so a concurrent winner or
 * a no-op batch inserts nothing, and `uniq_work_attempt_outcome_attempt`
 * makes a repeated write harmless.
 *
 * The row denormalizes task features (kind, risk, size, tags, project, work
 * version), the settings the Attempt ran with (executor, tool, model, effort,
 * decider), usage (tokens, committed and estimated cost), wall time, and the
 * outcome. Failure provenance remains on the original Attempt.
 * `reworked_at` is stamped when a later Attempt is admitted on the same Work
 * Item. After a run that handed in a result that is rework; after a run that
 * broke, expired or waited it is only a retry.
 */

import { and, desc, eq, gte, lte, ne, sql, type SQL } from "drizzle-orm";
import {
	tedis,
	workAttemptOutcomes as outcomes,
	workItems as items,
	workInteractions as interactions,
} from "../../schema-pg/core";
import type { DbQueryClient } from "../../query-client";
import type { WorkAttemptOutcomeRow } from "../../schema/work-attempts";
import type { WorkItemKind } from "../../schema/work-item-enums";
import { outcomeFailureAttribution } from "./attempt-failure-attribution";
import { calculatedOutcomeCosts } from "./observed-cost";
import { visibleWorkItemReference } from "./personal-feed";

export interface WorkAttemptOutcomeSummaryRow {
	workKind: WorkItemKind;
	/** Never null in rows the settlement builder writes; nullable column. */
	tool: string | null;
	model: string | null;
	effort: string | null;
	attempts: number;
	succeeded: number;
	landedUnverified: number;
	waitingOnUser: number;
	failed: number;
	rejected: number;
	cancelled: number;
	expired: number;
	reworked: number;
	decidedByClef: number;
	decidedByRules: number;
	decidedByExplore: number;
	tokensIn: number;
	tokensOut: number;
	/** Committed or runner-estimated spend over every settled Attempt. */
	costMicros: number;
	/** `succeeded / attempts`. */
	successRate: number;
	/** `(succeeded + landed_unverified) / attempts`. */
	landedRate: number;
	/** Share of Attempts whose handed-in result a later Attempt had to redo. */
	reworkRate: number;
	/** Reported spend over succeeded Attempts divided by their count. */
	costPerSuccessMicros: number | null;
	/** Wall time over succeeded Attempts divided by their count. */
	timePerSuccessMs: number | null;
	/** Succeeded and never reworked by a later Attempt. */
	verified: number;
	/** Attempts weighted by recency: full inside `recentSince`, `olderWeight` before. */
	weightedAttempts: number;
	/** Verified successes weighted by recency. */
	weightedVerified: number;
	/** Attempts whose spend was reported. */
	pricedAttempts: number;
	/** Mean Attempt number of succeeded Attempts: 1 means first try. */
	roundsPerSuccess: number | null;
	/** Attempts that ended waiting on a person, per Work Item they touched. */
	personAsks: number;
	personAskAttempts: number;
}

export interface WorkAttemptOutcomeSummary<Row = WorkAttemptOutcomeSummaryRow> {
	observedAt: string;
	rows: Row[];
	projectCosts?: {
		projectId: string | null;
		costPerCompletedItemUsd: number | null;
	}[];
}

export interface WorkAttemptOutcomeReportRow extends WorkAttemptOutcomeSummaryRow {
	personWaitSamples: number;
	averagePersonWaitSeconds: number | null;
}

interface AttemptOutcomeSummaryParams {
	orgId: string;
	projectId?: string;
	workKind?: WorkItemKind;
	viewerUserId?: string;
	riskLevel?: WorkAttemptOutcomeRow["riskLevel"];
	size?: string;
	tools?: readonly string[];
	startedSince?: string;
	policyRevision?: number;
	headroomAbove?: number;
	headroomAtMost?: number;
	/** Omit lease expiries and failures the model is not known to own. */
	excludeInfrastructure?: boolean;
	since?: string;
	until?: string;
	/** Attempts finished since then count in full in the weighted columns. */
	recentSince?: string;
	/** Weight of Attempts finished before `recentSince`. Default 0.5. */
	olderWeight?: number;
	limit?: number;
	includeReportMetrics?: boolean;
	includeProjectCosts?: boolean;
}

/** The summary's two statements, for the read above and its query plan. */
export function buildAttemptOutcomeQueries(
	db: DbQueryClient,
	params: AttemptOutcomeSummaryParams,
	costs = calculatedOutcomeCosts(),
) {
	const limit = Math.min(Math.max(Math.trunc(params.limit ?? 500), 1), 1000);
	const reportedCostMicros = costs.reportedMicros;
	const headroom = sql`CASE WHEN jsonb_typeof(${outcomes.metadata} #> '{routing,headroom}') = 'number' THEN (${outcomes.metadata} #>> '{routing,headroom}')::numeric END`;
	const weight = params.recentSince
		? sql`(case when ${outcomes.finishedAt} >= ${params.recentSince} then 1.0 else ${params.olderWeight ?? 0.5} end)`
		: sql`1.0`;
	const verified = sql`(${outcomes.outcome}='succeeded' and ${outcomes.reworkedAt} is null)`;
	// Assign a request to the Attempt in progress when it was created. Its
	// resolution may come later, including after a waiting Attempt settles.
	const waitSeconds = sql`floor(extract(epoch FROM ${interactions.resolvedAt}::timestamptz))::bigint - floor(extract(epoch FROM ${interactions.createdAt}::timestamptz))::bigint`;
	const personRequests = (aggregate: SQL) =>
		db.select({ value: aggregate }).from(interactions).where(sql`
				${interactions.orgId} = ${outcomes.orgId}
				and ${interactions.workItemId} = ${outcomes.workItemId}
				and ${interactions.targetType} = 'user'
				and ${interactions.kind} in ('question', 'input', 'handoff')
				and ${interactions.status} = 'resolved'
				and ${interactions.resolvedAt} >= ${interactions.createdAt}
				and ${interactions.createdAt} >= ${outcomes.startedAt}
				and ${interactions.createdAt} < ${outcomes.finishedAt}
			`);
	const reportMetrics = params.includeReportMetrics
		? {
				personWaitSamples: sql<number>`sum((${personRequests(sql`count(*)`)}))`
					.mapWith(Number)
					.as("g_report_person_samples"),
				personWaitSeconds:
					sql<number>`coalesce(sum((${personRequests(sql`sum(${waitSeconds})`)})), 0)`
						.mapWith(Number)
						.as("g_report_person_seconds"),
			}
		: undefined;
	// A tedi's own runs record no model. The report names the tedi, as a runner
	// that hands Work to a tedi already does, so its runs are not anonymous.
	const reportModel = sql<string | null>`coalesce(${outcomes.model}, (${db
		.select({ slug: tedis.slug })
		.from(tedis).where(sql`${outcomes.executorType} = 'tedi'
			and ${tedis.organizationId} = ${outcomes.orgId}
			and ${tedis.id} = ${outcomes.executorId}`)}))`;
	const modelGroup = params.includeReportMetrics
		? sql.raw("g_report_model")
		: outcomes.model;
	const attemptSummary = db
		.select({
			workKind: outcomes.workKind,
			tool: outcomes.tool,
			model: params.includeReportMetrics
				? reportModel.as("g_report_model")
				: outcomes.model,
			effort: outcomes.effort,
			attempts: sql<number>`count(*)`.mapWith(Number).as("g_attempts"),
			succeeded:
				sql<number>`sum(case when ${outcomes.outcome}='succeeded' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_succeeded"),
			landedUnverified:
				sql<number>`sum(case when ${outcomes.outcome}='landed_unverified' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_landed_unverified"),
			waitingOnUser:
				sql<number>`sum(case when ${outcomes.outcome}='waiting_on_user' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_waiting_on_user"),
			failed:
				sql<number>`sum(case when ${outcomes.outcome}='failed' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_failed"),
			rejected:
				sql<number>`sum(case when ${outcomes.outcome}='rejected' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_rejected"),
			cancelled:
				sql<number>`sum(case when ${outcomes.outcome}='cancelled' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_cancelled"),
			expired:
				sql<number>`sum(case when ${outcomes.outcome}='expired' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_expired"),
			reworked:
				sql<number>`sum(case when ${outcomes.reworkedAt} is not null and ${outcomes.outcome} in ('succeeded', 'landed_unverified', 'rejected') then 1 else 0 end)`
					.mapWith(Number)
					.as("g_reworked"),
			decidedByClef:
				sql<number>`sum(case when ${outcomes.decider}='clef' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_decider_clef"),
			decidedByRules:
				sql<number>`sum(case when ${outcomes.decider}='rules' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_decider_rules"),
			decidedByExplore:
				sql<number>`sum(case when ${outcomes.decider}='explore' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_decider_explore"),
			tokensIn: sql<number>`coalesce(sum(${outcomes.tokensIn}),0)`
				.mapWith(Number)
				.as("g_tokens_in"),
			tokensOut: sql<number>`coalesce(sum(${outcomes.tokensOut}),0)`
				.mapWith(Number)
				.as("g_tokens_out"),
			costMicros: sql<number>`coalesce(sum(${reportedCostMicros}),0)`
				.mapWith(Number)
				.as("g_cost_micros"),
			successCostMicros:
				sql<number>`sum(case when ${outcomes.outcome}='succeeded' then ${reportedCostMicros} end)`.as(
					"g_success_cost_micros",
				),
			pricedSuccesses:
				sql<number>`count(case when ${outcomes.outcome}='succeeded' then ${reportedCostMicros} end)`
					.mapWith(Number)
					.as("g_priced_successes"),
			successWallTimeMs:
				sql<number>`coalesce(sum(case when ${outcomes.outcome}='succeeded' then ${outcomes.wallTimeMs} else 0 end),0)`
					.mapWith(Number)
					.as("g_success_wall_ms"),
			verified: sql<number>`sum(case when ${verified} then 1 else 0 end)`
				.mapWith(Number)
				.as("g_verified"),
			weightedAttempts: sql<number>`coalesce(sum(${weight}),0)`
				.mapWith(Number)
				.as("g_weighted_attempts"),
			weightedVerified:
				sql<number>`coalesce(sum(case when ${verified} then ${weight} else 0 end),0)`
					.mapWith(Number)
					.as("g_weighted_verified"),
			pricedAttempts: sql<number>`count(${reportedCostMicros})`
				.mapWith(Number)
				.as("g_priced_attempts"),
			successRounds:
				sql<number>`coalesce(sum(case when ${outcomes.outcome}='succeeded' then ${outcomes.attemptNumber} else 0 end),0)`
					.mapWith(Number)
					.as("g_success_rounds"),
			personAskAttempts:
				sql<number>`sum(case when ${outcomes.outcome}='waiting_on_user' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_person_ask_attempts"),
			personAskItems:
				sql<number>`count(distinct case when ${outcomes.outcome}='waiting_on_user' then ${outcomes.workItemId} end)`
					.mapWith(Number)
					.as("g_person_ask_items"),
			distinctItems: sql<number>`count(distinct ${outcomes.workItemId})`
				.mapWith(Number)
				.as("g_distinct_items"),
			...reportMetrics,
		})
		.from(outcomes)
		.where(
			and(
				eq(outcomes.orgId, params.orgId),
				params.excludeInfrastructure
					? and(
							ne(outcomes.outcome, "expired"),
							sql`coalesce(${outcomeFailureAttribution(db)}, 'model') = 'model'`,
						)
					: undefined,
				params.projectId ? eq(outcomes.projectId, params.projectId) : undefined,
				params.workKind ? eq(outcomes.workKind, params.workKind) : undefined,
				params.riskLevel ? eq(outcomes.riskLevel, params.riskLevel) : undefined,
				params.size ? eq(outcomes.size, params.size) : undefined,
				params.tools?.length
					? sql`${outcomes.tool} IN (${sql.join(
							params.tools.map((tool) => sql`${tool}`),
							sql`, `,
						)})`
					: undefined,
				params.viewerUserId
					? visibleWorkItemReference(db, outcomes, params.viewerUserId)
					: undefined,
				params.startedSince
					? gte(outcomes.startedAt, params.startedSince)
					: undefined,
				params.policyRevision !== undefined
					? eq(
							sql`CASE WHEN jsonb_typeof(${outcomes.metadata} #> '{routing,policyRevision}') = 'number' THEN (${outcomes.metadata} #>> '{routing,policyRevision}')::numeric END`,
							params.policyRevision,
						)
					: undefined,
				params.headroomAbove !== undefined
					? sql`${headroom} > ${params.headroomAbove}`
					: undefined,
				params.headroomAtMost !== undefined
					? lte(headroom, params.headroomAtMost)
					: undefined,
				params.since ? gte(outcomes.finishedAt, params.since) : undefined,
				params.until ? lte(outcomes.finishedAt, params.until) : undefined,
			),
		)
		.groupBy(outcomes.workKind, outcomes.tool, modelGroup, outcomes.effort)
		.orderBy(
			desc(sql`count(*)`),
			outcomes.workKind,
			outcomes.tool,
			modelGroup,
			outcomes.effort,
		)
		.limit(limit);
	const projectCosts =
		params.includeProjectCosts && params.since && params.until
			? db
					.select({
						projectId: items.projectId,
						costPerCompletedItemUsd: sql<number | null>`
							CASE WHEN COUNT(${reportedCostMicros}) = COUNT(*)
							THEN SUM(${reportedCostMicros}) / 1000000.0 / COUNT(DISTINCT ${items.id})
							END`
							.mapWith(Number)
							.as("project_cost_per_completed_item_usd"),
					})
					.from(items)
					// Keep SQLite from walking all of the organization's Attempt history first.
					.crossJoin(outcomes)
					.where(
						and(
							eq(items.orgId, params.orgId),
							eq(items.disposition, "completed"),
							gte(items.completedAt, params.since),
							lte(items.completedAt, params.until),
							eq(outcomes.orgId, items.orgId),
							eq(outcomes.workItemId, items.id),
						),
					)
					.groupBy(items.projectId)
			: undefined;
	return { attemptSummary, projectCosts };
}

/**
 * Win rate, cost per success and time per success per org x task kind x
 * (tool, model, effort). Cost prefers committed micros and falls back to the
 * runner-estimated USD figure; a bucket with no succeeded Attempt reports
 * null for its per-success rates rather than zero.
 */
export async function summarizeWorkAttemptOutcomes(
	db: DbQueryClient,
	params: AttemptOutcomeSummaryParams,
	costs = calculatedOutcomeCosts(),
): Promise<WorkAttemptOutcomeSummary<WorkAttemptOutcomeReportRow>> {
	const queries = buildAttemptOutcomeQueries(db, params, costs);
	const [rows, completedProjectCosts] = await Promise.all([
		queries.attemptSummary,
		queries.projectCosts,
	]);
	return {
		observedAt: new Date().toISOString(),
		...(completedProjectCosts && { projectCosts: completedProjectCosts }),
		rows: rows.map(
			({
				successCostMicros,
				pricedSuccesses,
				successWallTimeMs,
				successRounds,
				personAskItems,
				distinctItems,
				personWaitSeconds,
				...row
			}) => ({
				...row,
				roundsPerSuccess: row.succeeded ? successRounds / row.succeeded : null,
				personAsks: distinctItems ? personAskItems / distinctItems : 0,
				personWaitSamples: row.personWaitSamples ?? 0,
				averagePersonWaitSeconds: row.personWaitSamples
					? (personWaitSeconds ?? 0) / row.personWaitSamples
					: null,
				successRate: row.succeeded / row.attempts,
				landedRate: (row.succeeded + row.landedUnverified) / row.attempts,
				reworkRate: row.reworked / row.attempts,
				costPerSuccessMicros:
					row.succeeded && pricedSuccesses === row.succeeded
						? Number(successCostMicros) / row.succeeded
						: null,
				timePerSuccessMs: row.succeeded
					? successWallTimeMs / row.succeeded
					: null,
			}),
		),
	};
}
