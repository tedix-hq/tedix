import { and, asc, desc, eq, gt, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { AgentSessionRequestRow } from "../../schema/agent-session-requests";
import type { AgentSessionRequestOwner } from "../agent-session-requests";
import { FILING_SURFACE, ledgerOwner } from "./filing-sql";
import { agentSessionRequests } from "../../schema-pg/tables/external-agents";

function unfiledRequestPredicate(
	owner: AgentSessionRequestOwner & { learningOwnerId?: string },
) {
	// A constant JSON path lets Postgres prove idx_learning_event_pending_filing's
	// partial predicate; a bound path parameter cannot match it in a generic plan.
	const pendingFlag = sql`e.metadata #> '{pending}' = 'true'::jsonb`;
	return and(
		eq(agentSessionRequests.organizationId, owner.organizationId),
		eq(agentSessionRequests.userId, owner.userId),
		isNull(agentSessionRequests.projectId),
		sql`${agentSessionRequests.status} not in ('done', 'cancelled')`,
		// The OFFSET 0 fence keeps the planner from pulling the
		// subquery up into an anti-join that reads every filing event of the
		// organization; it runs one partial-index lookup per open candidate row
		// instead, walked in source_at order so the LIMIT stops the walk early.
		sql`not exists (select 1 from learning_interaction_events e where e.organization_id = ${owner.organizationId} and e.issue_key = 'request-filing:' || ${agentSessionRequests.id} and e.surface = ${FILING_SURFACE} and ${ledgerOwner(sql`e.metadata`)} = ${owner.userId} and ${pendingFlag} and e.occurred_at >= ${agentSessionRequests.updatedAt} offset 0)`,
	);
}

function eligibleForFiling(now: string) {
	return or(
		isNull(agentSessionRequests.filingRetryAt),
		lte(agentSessionRequests.filingRetryAt, now),
	);
}

export async function listUnfiledRequests(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner & { learningOwnerId?: string },
	now = new Date().toISOString(),
) {
	return db
		.select()
		.from(agentSessionRequests)
		.where(and(unfiledRequestPredicate(owner), eligibleForFiling(now)))
		.orderBy(desc(agentSessionRequests.sourceAt))
		.limit(200);
}

export async function hasUnfiledRequests(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner & { learningOwnerId?: string },
	now = new Date().toISOString(),
): Promise<boolean> {
	const rows = await db
		.select({ id: agentSessionRequests.id })
		.from(agentSessionRequests)
		.where(and(unfiledRequestPredicate(owner), eligibleForFiling(now)))
		.limit(1);
	return rows.length > 0;
}

export async function nextRequestFilingRetryAt(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner,
	now: string,
) {
	const [row] = await db
		.select({ at: agentSessionRequests.filingRetryAt })
		.from(agentSessionRequests)
		.where(
			and(
				unfiledRequestPredicate(owner),
				gt(agentSessionRequests.filingRetryAt, now),
			),
		)
		.orderBy(asc(agentSessionRequests.filingRetryAt))
		.limit(1);
	return row?.at ?? null;
}

export async function deferRequestFiling(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner,
	row: Pick<AgentSessionRequestRow, "id" | "updatedAt">,
	retryAt: string,
) {
	await db
		.update(agentSessionRequests)
		.set({ filingRetryAt: retryAt })
		.where(
			and(
				eq(agentSessionRequests.organizationId, owner.organizationId),
				eq(agentSessionRequests.userId, owner.userId),
				eq(agentSessionRequests.id, row.id),
				eq(agentSessionRequests.updatedAt, row.updatedAt),
				isNull(agentSessionRequests.projectId),
				or(
					isNull(agentSessionRequests.filingRetryAt),
					lt(agentSessionRequests.filingRetryAt, retryAt),
				),
			),
		);
}

export async function countUnfiledRequests(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner,
) {
	const [row] = await buildUnfiledRequestCountStatement(db, owner);
	return row?.total ?? 0;
}

export function buildUnfiledRequestCountStatement(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner,
) {
	return db
		.select({ total: sql<number>`count(*)`.mapWith(Number) })
		.from(agentSessionRequests)
		.where(
			and(
				eq(agentSessionRequests.organizationId, owner.organizationId),
				eq(agentSessionRequests.userId, owner.userId),
				isNull(agentSessionRequests.projectId),
				sql`${agentSessionRequests.status} not in ('done', 'cancelled')`,
			),
		);
}
