/**
 * Query plans for the reviewed production report catalog. Each page read is
 * run once, to show its plan and where its time goes.
 */

import { and, desc, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import { TEDIS_FEED_PAGE_SIZE } from "@tedix/api-contract/schemas/work-activity";
import { ACTIVITY_RESULT_OUTCOMES } from "@tedix/api-contract/schemas/work-factory-projections";
import { withoutJit } from "../core-store/statement-budget";
import type { DbQueryClient } from "../query-client";
import { billingAccounts } from "../schema-pg/tables/billing";
import { workItems } from "../schema-pg/tables/work";
import { workspaceFeedCursors } from "../schema-pg/tables/workspaces";
import { buildMeterChargedCreditReads } from "./billing/meter-charges";
import { buildOrgMeterUsageReads } from "./billing/meters";
import { buildFactLifecycleRead } from "./flywheel/fact-lifecycle";
import { buildProducerQualityRead } from "./flywheel/producer-quality";
import { buildMemoryHealthReads } from "./memory-graph/health";
import { buildAttentionSourceStatements } from "./work-attention";
import { buildWorkMapReads } from "./work-items/map";
import { buildWorkActivityPage } from "./work-items/activity";
import { buildOrgWorkAttemptsPage } from "./work-items/projections";
import { buildAttemptOutcomeQueries } from "./work-items/attempt-outcomes";
import { buildDeadlineDecisionCandidates } from "./work-items/deadline-decisions";
import {
	buildRoutingOutcomesQuery,
	buildRoutingSpendQuery,
} from "./work-items/routing-outcome-summaries";
import { buildRunnerUsageQueries } from "./work-items/runner-usage";
import { listWorkOverEstimate } from "./work-items/work-cost-variance";
import { buildWorkspaceChatFollowsStatement } from "./workspace-chat-follow";
import { buildWorkspaceUnreadFeedsStatement } from "./workspace-unread";

/** Match the page's JIT setting when measuring its read. */
async function measureReportQuery(
	db: DbQueryClient,
	query: { getSQL(): SQL },
	jit: "disabled" | "default" = "disabled",
): Promise<string[]> {
	const explain = db.all<Record<string, unknown>>(
		sql`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${query.getSQL()}`,
	);
	const rows =
		jit === "default"
			? await explain
			: (await db.batch([withoutJit(db), explain]))[1];
	return rows.map((row) => String(row["QUERY PLAN"] ?? ""));
}

/**
 * Measured plans of the two heaviest page reads for one organization: the
 * 7-day Usage page (Work 9cc6625e, 8435eabf) and the Work page (Work 1b51d956).
 * Also the 30-day routing outcome summary (Work 11d979f0), the Brain figures
 * and charts (Work b9efbb3d), the Work attention list (Work a973b299) and the
 * unread reads over the 50 workspaces that changed last (Work f8481861).
 */
export async function explainPageReads(
	db: DbQueryClient,
	input: { orgId: string; now: Date },
): Promise<Array<{ name: string; plan: string[] }>> {
	const from = new Date(input.now.getTime() - 7 * 86_400_000).toISOString();
	const scope = { organizationId: input.orgId };
	const [period] = await db
		.select({
			periodStart: billingAccounts.periodStart,
			periodEnd: billingAccounts.periodEnd,
		})
		.from(billingAccounts)
		.where(eq(billingAccounts.organizationId, input.orgId));
	const billing: Array<{ name: string; plan: string[] }> = [];
	if (period) {
		const input = { ...scope, ...period };
		const charges = buildMeterChargedCreditReads(db, input);
		for (const [name, query] of Object.entries({
			...buildOrgMeterUsageReads(db, input),
			charged_tool_runs: charges.tool_runs,
			charged_background_work: charges.background_work,
			charged_storage: charges.storage,
		})) {
			billing.push({
				name: `billing_${name}`,
				plan: await measureReportQuery(db, query, "default"),
			});
		}
	}
	const [facts, edges] = buildMemoryHealthReads(db, scope);
	const brain: Array<{ name: string; plan: string[] }> = [];
	for (const [name, query] of [
		["brain_edges", edges],
		["brain_facts", facts],
		["brain_lifecycle", buildFactLifecycleRead(db, input.orgId)],
		[
			"brain_producers",
			// The report has no signed-in tedi, so it reads for the oldest one.
			buildProducerQualityRead(
				{
					orgId: input.orgId,
					tediId: sql`(SELECT id FROM tedis WHERE organization_id = ${input.orgId} ORDER BY created_at LIMIT 1)`,
				},
				new Date(input.now.getTime() - 14 * 86_400_000).toISOString(),
			),
		],
	] as const)
		brain.push({ name, plan: await measureReportQuery(db, query) });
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
	const attention: Array<{ name: string; plan: string[] }> = [];
	const [projects, activity, attempts, backlog, skills, runs] =
		buildAttentionSourceStatements(
			db,
			input.orgId,
			new Date(input.now.getTime() - 86_400_000).toISOString(),
		);
	for (const [name, query] of Object.entries({
		projects,
		activity,
		attempts,
		backlog,
		skills,
		runs,
	}))
		attention.push({
			name: `attention_${name}`,
			plan: await measureReportQuery(db, query),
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
	const changed = await db
		.select({
			workspaceId: workspaceFeedCursors.workspaceId,
			lastSeq: workspaceFeedCursors.lastSeq,
		})
		.from(workspaceFeedCursors)
		.where(eq(workspaceFeedCursors.organizationId, input.orgId))
		.orderBy(desc(workspaceFeedCursors.lastEventAt))
		.limit(50);
	const unread: Array<{ name: string; plan: string[] }> = [];
	for (const [name, query] of [
		[
			"unread_feeds",
			buildWorkspaceUnreadFeedsStatement({
				db,
				organizationId: input.orgId,
				readerIds: ["report"],
				workspaces: changed.map(({ workspaceId, lastSeq }) => ({
					workspaceId,
					afterSeq: Math.max(0, lastSeq - 100),
				})),
			}),
		],
		[
			"unread_chat_follows",
			buildWorkspaceChatFollowsStatement(
				db,
				{ organizationId: input.orgId, userId: "report" },
				changed.map(({ workspaceId }) => workspaceId),
			),
		],
	] as const)
		unread.push({ name, plan: await measureReportQuery(db, query) });
	const usagePlans: Array<{ name: string; plan: string[] }> = [];
	for (const [name, query] of usage)
		if (query)
			usagePlans.push({ name, plan: await measureReportQuery(db, query) });
	// Reports run as an agent. Use a recent Work owner's actual scope instead
	// of explaining an empty lookup for the runner's identity.
	const [owner] = await db
		.select({ userId: workItems.accountableOwnerId })
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, input.orgId),
				eq(workItems.accountableOwnerType, "user"),
				isNotNull(workItems.accountableOwnerId),
			),
		)
		.orderBy(desc(workItems.createdAt))
		.limit(1);
	const updatesScope = {
		orgId: input.orgId,
		viewerUserId: owner?.userId ?? "report",
		feedActor: "tedis" as const,
		limit: TEDIS_FEED_PAGE_SIZE,
	};
	return [
		{
			name: "updates_tedis_work",
			plan: await measureReportQuery(
				db,
				buildWorkActivityPage(db, updatesScope),
				"default",
			),
		},
		{
			name: "updates_tedis_results",
			plan: await measureReportQuery(
				db,
				buildOrgWorkAttemptsPage(db, {
					...updatesScope,
					outcomes: [...ACTIVITY_RESULT_OUTCOMES],
				}),
				"default",
			),
		},
		{
			name: "deadline_decision_candidates",
			plan: await measureReportQuery(
				db,
				buildDeadlineDecisionCandidates(
					db,
					{ orgId: input.orgId, userId: owner?.userId ?? "report" },
					input.now,
				),
			),
		},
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
		...brain,
		...billing,
		...attention,
		...workMap,
		...unread,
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
