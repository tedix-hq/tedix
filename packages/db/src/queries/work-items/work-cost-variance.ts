import { and, desc, eq, gte, isNull, lt, lte, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workBudgetEnvelopes as d1WorkBudgetEnvelopes } from "../../schema/work-factory";
import { workAttemptOutcomes as d1WorkAttemptOutcomes } from "../../schema/work-attempts";
import type { WorkItemKind } from "../../schema/work-item-enums";
import { observedCostMicros } from "./observed-cost";
import { visibleWorkItemReference } from "./personal-feed";

export async function listWorkOverEstimate(
	db: DbQueryClient,
	input: { orgId: string; from: string; to: string },
) {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const actual = observedCostMicros(db, outcomes);
	const expected = jsonRead(
		db,
		outcomes.metadata,
		["expectedCostUsd"],
		"number",
	);
	const actualUsd = sql<number>`SUM(${actual}) / 1000000.0`;
	const expectedUsd = sql<number>`SUM(${expected})`;
	return db
		.select({
			workItemId: outcomes.workItemId,
			actualUsd: actualUsd.mapWith(Number).as("over_actual_usd"),
			expectedUsd: expectedUsd.mapWith(Number).as("over_expected_usd"),
		})
		.from(outcomes)
		.where(
			and(
				eq(outcomes.orgId, input.orgId),
				gte(outcomes.finishedAt, input.from),
				lt(outcomes.finishedAt, input.to),
				sql`${actual} IS NOT NULL AND ${expected} > 0`,
			),
		)
		.groupBy(outcomes.workItemId)
		.having(sql`${actualUsd} > ${expectedUsd}`)
		.orderBy(desc(sql`${actualUsd} - ${expectedUsd}`), outcomes.workItemId)
		.limit(10);
}

export async function estimateObservedWorkCost(
	db: DbQueryClient,
	p: {
		orgId: string;
		workKind: WorkItemKind;
		tool: string;
		model: string;
		since: string;
	},
) {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const [row] = await db
		.select({
			expectedCostUsd: sql<
				number | null
			>`AVG(${observedCostMicros(db, outcomes)}) / 1000000.0`
				.mapWith(Number)
				.as("expected_cost_usd"),
		})
		.from(outcomes)
		.where(
			and(
				eq(outcomes.orgId, p.orgId),
				eq(outcomes.workKind, p.workKind),
				eq(outcomes.tool, p.tool),
				eq(outcomes.model, p.model),
				gte(outcomes.finishedAt, p.since),
			),
		);
	return row?.expectedCostUsd ?? null;
}

export async function summarizeWorkCostVariance(
	db: DbQueryClient,
	p: {
		orgId: string;
		projectId?: string;
		workKind?: WorkItemKind;
		viewerUserId?: string;
		since: string;
		until: string;
		limit?: number;
	},
) {
	const limit = Math.min(Math.max(Math.trunc(p.limit ?? 500), 1), 500);
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const envelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const actual = observedCostMicros(db, outcomes);
	const expected = jsonRead(
		db,
		outcomes.metadata,
		["expectedCostUsd"],
		"number",
	);
	const cohort = db.$with("cost_variance_attempts").as(
		db
			.select({
				workItemId: outcomes.workItemId,
				attemptId: outcomes.attemptId,
				workKind: outcomes.workKind,
				tool: outcomes.tool,
				model: outcomes.model,
				finishedAt: outcomes.finishedAt,
				actual: sql<number | null>`${actual}`.as("actual_micros"),
				expected: sql<number | null>`ROUND(${expected} * 1000000)`.as(
					"expected_micros",
				),
			})
			.from(outcomes)
			.where(
				and(
					eq(outcomes.orgId, p.orgId),
					gte(outcomes.finishedAt, p.since),
					lte(outcomes.finishedAt, p.until),
					p.projectId ? eq(outcomes.projectId, p.projectId) : undefined,
					p.workKind ? eq(outcomes.workKind, p.workKind) : undefined,
					p.viewerUserId
						? visibleWorkItemReference(db, outcomes, p.viewerUserId)
						: undefined,
				),
			),
	);
	const paired = sql`${cohort.actual} IS NOT NULL AND ${cohort.expected} > 0`;
	const totalActual = sql`SUM(${cohort.actual})`;
	const totals = {
		attempts: sql<number>`COUNT(*)`.mapWith(Number).as("cost_attempts"),
		unpricedAttempts: sql<number>`COUNT(*) - COUNT(${cohort.actual})`
			.mapWith(Number)
			.as("cost_unpriced"),
		actualCostMicros: sql<number | null>`${totalActual}`
			.mapWith(Number)
			.as("cost_actual"),
		expectedCostMicros: sql<number | null>`SUM(${cohort.expected})`
			.mapWith(Number)
			.as("cost_expected"),
		variance: sql<
			number | null
		>`1.0 * SUM(CASE WHEN ${paired} THEN ${cohort.actual} END)
			/ NULLIF(SUM(CASE WHEN ${paired} THEN ${cohort.expected} END), 0)`
			.mapWith(Number)
			.as("cost_variance"),
	};
	const [byAgentAndModel, worstWorkItems, unpricedAttempts] = await db.batch([
		db
			.with(cohort)
			.select({
				workKind: cohort.workKind,
				agent: cohort.tool,
				model: cohort.model,
				...totals,
			})
			.from(cohort)
			.groupBy(cohort.workKind, cohort.tool, cohort.model)
			.orderBy(
				desc(totals.attempts),
				cohort.workKind,
				cohort.tool,
				cohort.model,
			)
			.limit(limit + 1),
		db
			.with(cohort)
			.select({
				workItemId: cohort.workItemId,
				...totals,
				alertLimitMicros: sql<number>`${envelopes.limitMicros}`
					.mapWith(Number)
					.as("cost_alert_limit"),
				overAlertMicros: sql<number>`${totalActual} - ${envelopes.limitMicros}`
					.mapWith(Number)
					.as("cost_over_limit"),
			})
			.from(cohort)
			.innerJoin(
				envelopes,
				and(
					eq(envelopes.orgId, p.orgId),
					eq(envelopes.scopeType, "work_item"),
					eq(envelopes.scopeId, cohort.workItemId),
					eq(envelopes.currency, "USD"),
					eq(envelopes.mode, "alert"),
					eq(envelopes.enabled, true),
					sql`${envelopes.limitMicros} > 0`,
				),
			)
			.groupBy(cohort.workItemId, envelopes.limitMicros)
			.having(sql`${totalActual} > ${envelopes.limitMicros}`)
			.orderBy(
				desc(sql`${totalActual} - ${envelopes.limitMicros}`),
				cohort.workItemId,
			)
			.limit(10),
		db
			.with(cohort)
			.select({
				workItemId: cohort.workItemId,
				attemptId: cohort.attemptId,
				workKind: cohort.workKind,
				agent: cohort.tool,
				model: cohort.model,
			})
			.from(cohort)
			.where(isNull(cohort.actual))
			.orderBy(desc(cohort.finishedAt), cohort.attemptId)
			.limit(51),
	]);
	return {
		since: p.since,
		until: p.until,
		byAgentAndModel: byAgentAndModel.slice(0, limit),
		byAgentAndModelTruncated: byAgentAndModel.length > limit,
		worstWorkItems,
		unpricedAttempts: unpricedAttempts.slice(0, 50),
		unpricedAttemptsTruncated: unpricedAttempts.length > 50,
	};
}
