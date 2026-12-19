import { and, asc, desc, eq, gt, isNull, lt, lte, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, sqliteIndexHint } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	agentSessionRequests as schemaAgentSessionRequests,
	type AgentSessionRequestRow,
} from "../../schema/agent-session-requests";
import type { AgentSessionRequestOwner } from "../agent-session-requests";
import { FILING_SURFACE, ledgerOwner, metadataFlag } from "./filing-sql";

function unfiledRequestPredicate(
	db: DbQueryClient,
	agentSessionRequests: typeof schemaAgentSessionRequests,
	owner: AgentSessionRequestOwner & { learningOwnerId?: string },
) {
	const postgres = coreStore(db) === "postgres";
	// A constant JSON path lets Postgres prove idx_learning_event_pending_filing's
	// partial predicate; a bound path parameter cannot match it in a generic plan.
	const pendingFlag = postgres
		? sql`e.metadata #> '{pending}' = 'true'::jsonb`
		: metadataFlag(db, sql`e.metadata`, "pending");
	const pendingLookupFence = postgres ? sql` offset 0` : sql``;
	return and(
		eq(agentSessionRequests.organizationId, owner.organizationId),
		eq(agentSessionRequests.userId, owner.userId),
		isNull(agentSessionRequests.projectId),
		sql`${agentSessionRequests.status} not in ('done', 'cancelled')`,
		// The unary + keeps the owner term off the owner/occurred index on D1 so
		// the probe seeks this one request's pending filing by issue key.
		// On Postgres, the OFFSET 0 fence keeps the planner from pulling the
		// subquery up into an anti-join that reads every filing event of the
		// organization; it runs one partial-index lookup per open candidate row
		// instead, walked in source_at order so the LIMIT stops the walk early.
		sql`not exists (select 1 from learning_interaction_events e where e.organization_id = ${owner.organizationId} and e.issue_key = 'request-filing:' || ${agentSessionRequests.id} and e.surface = ${FILING_SURFACE} and ${sqliteIndexHint(db, ledgerOwner(db, sql`e.metadata`))} = ${owner.userId} and ${pendingFlag} and e.occurred_at >= ${agentSessionRequests.updatedAt}${pendingLookupFence})`,
	);
}

function eligibleForFiling(
	agentSessionRequests: typeof schemaAgentSessionRequests,
	now: string,
) {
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
	const agentSessionRequests = coreTable(db, schemaAgentSessionRequests);
	return db
		.select()
		.from(agentSessionRequests)
		.where(
			and(
				unfiledRequestPredicate(db, agentSessionRequests, owner),
				eligibleForFiling(agentSessionRequests, now),
			),
		)
		.orderBy(desc(agentSessionRequests.sourceAt))
		.limit(200);
}

export async function hasUnfiledRequests(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner & { learningOwnerId?: string },
	now = new Date().toISOString(),
): Promise<boolean> {
	const agentSessionRequests = coreTable(db, schemaAgentSessionRequests);
	const rows = await db
		.select({ id: agentSessionRequests.id })
		.from(agentSessionRequests)
		.where(
			and(
				unfiledRequestPredicate(db, agentSessionRequests, owner),
				eligibleForFiling(agentSessionRequests, now),
			),
		)
		.limit(1);
	return rows.length > 0;
}

export async function nextRequestFilingRetryAt(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner,
	now: string,
) {
	const agentSessionRequests = coreTable(db, schemaAgentSessionRequests);
	const [row] = await db
		.select({ at: agentSessionRequests.filingRetryAt })
		.from(agentSessionRequests)
		.where(
			and(
				unfiledRequestPredicate(db, agentSessionRequests, owner),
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
	const agentSessionRequests = coreTable(db, schemaAgentSessionRequests);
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
	const agentSessionRequests = coreTable(db, schemaAgentSessionRequests);
	const [row] = await db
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
	return row?.total ?? 0;
}
