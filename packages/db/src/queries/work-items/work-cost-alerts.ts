import { and, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	workBudgetEnvelopes as d1WorkBudgetEnvelopes,
	workBudgetReservations as d1WorkBudgetReservations,
} from "../../schema/work-factory";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import { workItemComments as d1WorkItemComments } from "../../schema/work-items";

/** Post once when this settlement takes cumulative Work spend over the limit. */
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
	const envelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const reservations = coreTable(db, d1WorkBudgetReservations);
	const events = coreTable(db, d1WorkEvents);
	const comments = coreTable(db, d1WorkItemComments);
	const total = sql`(SELECT SUM(r.consumed_micros) FROM ${reservations} r
		WHERE r.org_id=${p.orgId} AND r.envelope_id="work_budget_envelopes"."id"
		AND r.work_item_id=${p.workItemId} AND r.state='consumed')`;
	return db.insert(comments).select(
		db
			.select({
				id: sql<string>`${crypto.randomUUID()}`.as("comment_id"),
				orgId: envelopes.orgId,
				workItemId: envelopes.scopeId,
				authorType: sql<"system">`'system'`.as("author_type"),
				body: sql<string>`'Work cost exceeded its alert limit. Settled spend is $'
			|| ROUND(1.0 * ${total} / 1000000, 6)
			|| ' against a limit of $' || ROUND(1.0 * ${envelopes.limitMicros} / 1000000, 6)
			|| ' USD.'`.as("body"),
				createdAt: sql<string>`${p.settledAt}`.as("created_at"),
			})
			.from(envelopes)
			.where(
				and(
					eq(envelopes.orgId, p.orgId),
					eq(envelopes.scopeType, "work_item"),
					eq(envelopes.scopeId, p.workItemId),
					eq(envelopes.currency, "USD"),
					eq(envelopes.mode, "alert"),
					eq(envelopes.enabled, true),
					sql`${envelopes.limitMicros} > 0`,
					sql`${total} > ${envelopes.limitMicros} AND ${total} - ${p.actualCostMicros} <= ${envelopes.limitMicros}`,
					sql`EXISTS (SELECT 1 FROM ${events} e WHERE e.id=${p.settleEventId}
			AND e.org_id=${p.orgId} AND e.work_item_id=${p.workItemId}
			AND e.attempt_id=${p.attemptId})`,
				),
			),
	);
}
