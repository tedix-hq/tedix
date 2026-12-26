/**
 * Query plans for the reviewed production report catalog. Postgres plans use
 * plain `EXPLAIN`, which plans the statement without running it; the page
 * reads are also run, to show where their time goes.
 */

import { sql, type SQL } from "drizzle-orm";
import { withoutJit } from "../core-store/statement-budget";
import type { DbQueryClient } from "../query-client";
import {
	buildScorecardActivityAttemptsQuery,
	buildScorecardCodeRunsQuery,
	buildScorecardHomeRunsQuery,
} from "./work-items/agent-scorecard-activity-queries";
import {
	buildScorecardAsksQuery,
	buildScorecardHistoryAttemptsQuery,
} from "./work-items/agent-scorecard-history-queries";
import { buildScorecardSessionsQuery } from "./work-items/agent-scorecard-sessions";
import { buildWorkMapReads } from "./work-items/map";
import { buildAttemptOutcomeQueries } from "./work-items/attempt-outcomes";
import { compareRoutingOutcomes } from "./work-items/routing-outcome-check";
import {
	buildRoutingOutcomesQuery,
	buildRoutingSpendQuery,
} from "./work-items/routing-outcome-summaries";
import { buildRunnerUsageQueries } from "./work-items/runner-usage";
import { listWorkOverEstimate } from "./work-items/work-cost-variance";

/** A plan line, indented by its depth in the plan tree. */
export async function explainReportQuery(
	db: DbQueryClient,
	query: { getSQL(): SQL },
): Promise<string[]> {
	const rows = (await db.all(
		sql`EXPLAIN (COSTS TRUE, FORMAT TEXT) ${query.getSQL()}`,
	)) as Array<Record<string, unknown>>;
	return rows.map((row) => String(row["QUERY PLAN"] ?? ""));
}

/**
 * Plans of the scorecard reads (Work 4a2f7397, 7def2138) for one
 * organization. The session and ask reads are planned for a full chunk of
 * placeholder Work ids, the largest list one statement binds; the skill-run
 * read for placeholder tedi ids.
 */
export async function explainAgentScorecardReads(
	db: DbQueryClient,
	input: { orgId: string; now: Date },
): Promise<Array<{ name: string; plan: string[] }>> {
	const now = input.now.toISOString();
	const day = (days: number) =>
		new Date(input.now.getTime() - days * 86_400_000).toISOString();
	const workIds = Array.from(
		{ length: 500 },
		(_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
	);
	const statements = [
		{
			name: "scorecard_history_attempts_30d",
			query: buildScorecardHistoryAttemptsQuery(db, {
				orgId: input.orgId,
				since: day(30),
				now,
			}),
		},
		{
			name: "scorecard_activity_attempts_24h",
			query: buildScorecardActivityAttemptsQuery(db, {
				orgId: input.orgId,
				since: day(1),
				now,
			}),
		},
		{
			name: "scorecard_home_runs_24h",
			query: buildScorecardHomeRunsQuery(db, {
				orgId: input.orgId,
				since: day(1),
				now,
			}),
		},
		{
			name: "scorecard_skill_runs_24h",
			query: buildScorecardCodeRunsQuery(
				db,
				{ orgId: input.orgId, since: day(1), now },
				workIds.slice(0, 50),
			),
		},
		{
			name: "scorecard_asks_for_work_chunk",
			query: buildScorecardAsksQuery(
				db,
				{ orgId: input.orgId, since: day(30), now },
				workIds,
			),
		},
		{
			name: "scorecard_sessions_for_work_chunk",
			query: buildScorecardSessionsQuery(
				db,
				input.orgId,
				"codex",
				workIds,
				workIds,
			),
		},
	];
	const plans: Array<{ name: string; plan: string[] }> = [];
	for (const statement of statements)
		plans.push({
			name: statement.name,
			plan: await explainReportQuery(db, statement.query),
		});
	return plans;
}

/** Runs a report read the way the page does, without JIT, and returns its plan with row counts, timings and buffers. */
async function measureReportQuery(
	db: DbQueryClient,
	query: { getSQL(): SQL },
): Promise<string[]> {
	const [, rows] = await db.batch([
		withoutJit(db),
		db.all<Record<string, unknown>>(
			sql`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${query.getSQL()}`,
		),
	]);
	return rows.map((row) => String(row["QUERY PLAN"] ?? ""));
}

/**
 * Measured plans of the two heaviest page reads for one organization: the
 * 7-day Usage page (Work 9cc6625e, 8435eabf) and the Work page (Work 1b51d956).
 * Also the 30-day routing outcome summary (Work 11d979f0).
 */
export async function explainPageReads(
	db: DbQueryClient,
	input: { orgId: string; now: Date },
): Promise<Array<{ name: string; plan: string[] }>> {
	const from = new Date(input.now.getTime() - 7 * 86_400_000).toISOString();
	const queries = buildRunnerUsageQueries(db, {
		orgId: input.orgId,
		from,
		to: input.now.toISOString(),
		hourly: false,
	});
	const workMap: Array<{ name: string; plan: string[] }> = [];
	const reads = buildWorkMapReads(db, {
		orgId: input.orgId,
		now: input.now.toISOString(),
	});
	for (const [index, read] of reads.entries())
		workMap.push({
			name: `work_map_${index + 1}`,
			plan: await measureReportQuery(db, read),
		});
	const to = input.now.toISOString();
	const outcomes = buildAttemptOutcomeQueries(db, {
		orgId: input.orgId,
		since: from,
		until: to,
		limit: 1000,
		includeProjectCosts: true,
	});
	const usage: Array<[string, { getSQL(): SQL } | undefined]> = [
		["usage_outcomes_7d", outcomes.attemptSummary],
		["usage_project_costs_7d", outcomes.projectCosts],
		[
			"usage_over_estimate_7d",
			listWorkOverEstimate(db, { orgId: input.orgId, from, to }),
		],
		[
			"usage_provider_spend_7d",
			buildRoutingSpendQuery(db, {
				orgId: input.orgId,
				since: from,
				until: to,
				windowStart: from,
			}),
		],
	];
	const usagePlans: Array<{ name: string; plan: string[] }> = [];
	for (const [name, query] of usage)
		if (query)
			usagePlans.push({ name, plan: await measureReportQuery(db, query) });
	// Fixed windows, so every run of the report compares the same settled runs.
	// The earlier one has runs whose task labels only the backfill worked out.
	const routingCheck = await compareRoutingOutcomes(db, {
		orgId: input.orgId,
		windows: [
			{ since: "2026-12-23T00:00:00.000Z", until: "2026-12-25T00:00:00.000Z" },
			{ since: "2026-12-14T00:00:00.000Z", until: "2026-12-15T00:00:00.000Z" },
		],
	});
	return [
		{ name: "routing_outcomes_check", plan: routingCheck },
		{
			name: "routing_outcomes_30d",
			plan: await measureReportQuery(
				db,
				buildRoutingOutcomesQuery(db, {
					orgId: input.orgId,
					since: new Date(input.now.getTime() - 30 * 86_400_000).toISOString(),
					until: to,
				}),
			),
		},
		...workMap,
		...usagePlans,
		{
			name: "runner_usage_runs_7d",
			plan: await measureReportQuery(db, queries.runs),
		},
		{
			name: "runner_usage_plan_runs_7d",
			plan: await measureReportQuery(db, queries.planRuns({ from })),
		},
	];
}

export async function estimatedTableRows(
	db: DbQueryClient,
	tableName: string,
): Promise<number | null> {
	const [row] =
		(await db.all(sql`SELECT coalesce(sum(greatest(c.reltuples, 0)), 0) AS estimated_rows
			FROM pg_class c
			WHERE c.oid = to_regclass(${tableName})
				OR c.oid IN (SELECT i.inhrelid FROM pg_inherits i WHERE i.inhparent = to_regclass(${tableName}))`)) as Array<{
			estimated_rows: number | string | null;
		}>;
	const value = Number(row?.estimated_rows ?? Number.NaN);
	return Number.isFinite(value) ? Math.round(value) : null;
}
