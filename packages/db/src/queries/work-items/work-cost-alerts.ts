import { jsonRead } from "../../core-store/pg-sql";
import {
	workAttempts,
	workBudgetEnvelopes,
	workBudgetReservations,
	workEvents,
	workItemComments,
} from "../../schema-pg/tables/work";
import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";

const metric = (name: string) =>
	jsonRead(workAttempts.metadata, ["runnerMetrics", name], "number");

/** What the runs counted against one Work budget cost, and what they used. */
function settledRuns(
	db: DbQueryClient,
	p: { orgId: string; workItemId: string },
) {
	const basis = jsonRead(workAttempts.metadata, ["runnerMetrics", "costBasis"]);
	const cacheReads = sql`coalesce(${metric("cachedTokens")}, 0)`;
	const cacheWrites = sql`coalesce(${metric("cacheWriteTokens")}, 0)`;
	return db
		.select({
			envelopeId: workBudgetReservations.envelopeId,
			micros: sql<number>`sum(${workBudgetReservations.consumedMicros})`.as(
				"settled_micros",
			),
			runs: sql<number>`count(*)`.as("settled_runs"),
			metered:
				sql<number>`count(*) FILTER (WHERE ${basis} = 'metered_rate')`.as(
					"metered_runs",
				),
			planShare:
				sql<number>`count(*) FILTER (WHERE ${basis} = 'subscription_share')`.as(
					"plan_share_runs",
				),
			// Reported input includes cache reads and writes.
			uncachedInput:
				sql<number>`sum(greatest(coalesce(${metric("tokensIn")}, 0) - ${cacheReads} - ${cacheWrites}, 0))`.as(
					"uncached_input_tokens",
				),
			cacheReads: sql<number>`sum(${cacheReads})`.as("cache_read_tokens"),
			cacheWrites: sql<number>`sum(${cacheWrites})`.as("cache_write_tokens"),
			output: sql<number>`sum(coalesce(${metric("tokensOut")}, 0))`.as(
				"output_tokens",
			),
		})
		.from(workBudgetReservations)
		.leftJoin(
			workAttempts,
			eq(workAttempts.admissionId, workBudgetReservations.admissionId),
		)
		.where(
			and(
				eq(workBudgetReservations.orgId, p.orgId),
				eq(workBudgetReservations.workItemId, p.workItemId),
				// Reservations are indexed by envelope, not by Work.
				eq(
					workBudgetReservations.envelopeId,
					db
						.select({ id: workBudgetEnvelopes.id })
						.from(workBudgetEnvelopes)
						.where(
							and(
								eq(workBudgetEnvelopes.orgId, p.orgId),
								eq(workBudgetEnvelopes.scopeType, "work_item"),
								eq(workBudgetEnvelopes.scopeId, p.workItemId),
							),
						),
				),
				eq(workBudgetReservations.state, "consumed"),
			),
		)
		.groupBy(workBudgetReservations.envelopeId)
		.as("settled");
}

/**
 * Post once when this settlement takes cumulative Work cost over the limit.
 *
 * Readers without billing access get this line with its dollar amounts masked
 * (`withoutBillingFigureText`), so keep "Estimated cost is $" and put no other
 * billing figure in it.
 */
export function buildWorkCostAlertComment(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		settleEventId: string;
		actualCostMicros: number;
		settledAt: string;
	},
) {
	const envelopes = workBudgetEnvelopes;
	const events = workEvents;
	const comments = workItemComments;
	const settled = settledRuns(db, p);
	// A budget switched from stop to alert can hold runs without a cost basis.
	const basis = sql`CASE
		WHEN ${settled.metered} + ${settled.planShare} < ${settled.runs} THEN 'not recorded for every run'
		WHEN ${settled.planShare} = 0 THEN 'pay-per-use estimate, not an invoice'
		WHEN ${settled.metered} = 0 THEN 'plan share, not an extra charge'
		ELSE 'pay-per-use estimate and plan share' END`;
	const largest = sql`greatest(${settled.uncachedInput}, ${settled.cacheReads}, ${settled.cacheWrites}, ${settled.output})`;
	const tokenClass = sql`CASE ${largest}
		WHEN 0 THEN 'not reported'
		WHEN ${settled.cacheReads} THEN 'cache reads'
		WHEN ${settled.cacheWrites} THEN 'cache writes'
		WHEN ${settled.uncachedInput} THEN 'uncached input'
		ELSE 'output' END`;
	return db.insert(comments).select(
		db
			.select({
				id: sql<string>`${crypto.randomUUID()}`.as("comment_id"),
				orgId: envelopes.orgId,
				workItemId: envelopes.scopeId,
				authorType: sql<"system">`'system'`.as("author_type"),
				body: sql<string>`'Work cost exceeded its alert limit. Estimated cost is $'
			|| ROUND(1.0 * ${settled.micros} / 1000000, 6)
			|| ' against a limit of $' || ROUND(1.0 * ${envelopes.limitMicros} / 1000000, 6)
			|| ' USD. Basis: ' || ${basis}
			|| '. Runs included: ' || ${settled.runs}
			|| '. Largest token class: ' || ${tokenClass} || '.'`.as("body"),
				createdAt: sql<string>`${p.settledAt}`.as("created_at"),
			})
			.from(envelopes)
			.innerJoin(settled, eq(settled.envelopeId, envelopes.id))
			.where(
				and(
					eq(envelopes.orgId, p.orgId),
					eq(envelopes.scopeType, "work_item"),
					eq(envelopes.scopeId, p.workItemId),
					eq(envelopes.currency, "USD"),
					eq(envelopes.mode, "alert"),
					eq(envelopes.enabled, true),
					sql`${envelopes.limitMicros} > 0`,
					sql`${settled.micros} > ${envelopes.limitMicros} AND ${settled.micros} - ${p.actualCostMicros} <= ${envelopes.limitMicros}`,
					sql`EXISTS (SELECT 1 FROM ${events} e WHERE e.id=${p.settleEventId}
			AND e.org_id=${p.orgId} AND e.work_item_id=${p.workItemId}
			AND e.attempt_id=${p.attemptId})`,
				),
			),
	);
}
