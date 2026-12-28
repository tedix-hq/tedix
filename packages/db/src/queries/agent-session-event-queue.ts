import { announceCommittedSupervisorChange } from "../core-store/work-change";
import { and, asc, eq, isNull, lt, lte, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbQueryClient } from "../query-client";
import type { AgentSessionEventRow } from "../schema/agent-session-requests";
import type { AgentSessionRequestOwner } from "./agent-session-requests";
import { failedEventDueForRetry } from "./agent-session-retry";
import { insertionSequence } from "../core-store/pg-sql";
import { agentSessionEvents } from "../schema-pg/tables/external-agents";

/** A processing lease older than this may be taken over. */
const EVENT_LEASE_MS = 2 * 60_000;
/** Attempts before an event is left as failed. */
const AGENT_SESSION_EVENT_MAX_ATTEMPTS = 3;

/** Pending retries and leases preserve order; terminal failures do not block the session. */
function noEarlierPendingEvent(db: DbQueryClient) {
	const earlier = alias(agentSessionEvents, "earlier_session_event");
	return notExists(
		db
			.select({ id: earlier.id })
			.from(earlier)
			.where(
				and(
					eq(earlier.organizationId, agentSessionEvents.organizationId),
					eq(earlier.userId, agentSessionEvents.userId),
					eq(earlier.harness, agentSessionEvents.harness),
					eq(earlier.sessionKey, agentSessionEvents.sessionKey),
					eq(earlier.status, "pending"),
					lte(earlier.sourceAt, agentSessionEvents.sourceAt),
					or(
						lt(earlier.sourceAt, agentSessionEvents.sourceAt),
						and(
							eq(earlier.sourceAt, agentSessionEvents.sourceAt),
							lt(earlier.id, agentSessionEvents.id),
						),
					),
				),
			),
	);
}

/** Recovery sweeps seek distinct owners instead of scanning their event history. */
export async function listPendingAgentSessionEventOwners(
	db: DbQueryClient,
	now: string,
) {
	const stale = new Date(Date.parse(now) - EVENT_LEASE_MS).toISOString();
	return db
		.selectDistinct({
			organizationId: agentSessionEvents.organizationId,
			userId: agentSessionEvents.userId,
		})
		.from(agentSessionEvents)
		.where(
			or(
				and(
					eq(agentSessionEvents.status, "pending"),
					or(
						isNull(agentSessionEvents.claimedAt),
						lt(agentSessionEvents.claimedAt, stale),
					),
				),
				failedEventDueForRetry(db, now),
			),
		)
		.orderBy(agentSessionEvents.organizationId, agentSessionEvents.userId)
		.limit(100);
}

/** The caller's first pending event per session, including stale leases. */
export async function listPendingAgentSessionEvents(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & { limit: number; now: string },
): Promise<AgentSessionEventRow[]> {
	const stale = new Date(Date.parse(params.now) - EVENT_LEASE_MS).toISOString();
	const owner = and(
		eq(agentSessionEvents.organizationId, params.organizationId),
		eq(agentSessionEvents.userId, params.userId),
	);
	const pendingOwner = and(owner, eq(agentSessionEvents.status, "pending"));
	return db
		.select()
		.from(agentSessionEvents)
		.where(
			and(
				pendingOwner,
				noEarlierPendingEvent(db),
				or(
					isNull(agentSessionEvents.claimedAt),
					lt(agentSessionEvents.claimedAt, stale),
				),
			),
		)
		.orderBy(asc(agentSessionEvents.sourceAt), asc(agentSessionEvents.id))
		.limit(params.limit);
}

/** Take the processing lease of one event; false when another holds it. */
export async function claimAgentSessionEvent(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & { id: string; now: string },
): Promise<boolean> {
	const stale = new Date(Date.parse(params.now) - EVENT_LEASE_MS).toISOString();
	const target = db
		.select({ rowid: insertionSequence(agentSessionEvents) })
		.from(agentSessionEvents)
		.where(eq(agentSessionEvents.id, params.id))
		.limit(1);
	const rows = await db
		.update(agentSessionEvents)
		.set({
			claimedAt: params.now,
			attempts: sql`${agentSessionEvents.attempts} + 1`,
		})
		.where(
			and(
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				sql`${insertionSequence(agentSessionEvents)} = (${target})`,
				eq(agentSessionEvents.status, "pending"),
				noEarlierPendingEvent(db),
				or(
					isNull(agentSessionEvents.claimedAt),
					lt(agentSessionEvents.claimedAt, stale),
				),
			),
		)
		.returning({ id: agentSessionEvents.id });
	return rows.length === 1;
}

/**
 * Settle a claimed event: processed, or back to pending for another attempt
 * (failed once attempts are used up).
 */
export async function settleAgentSessionEvent(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & {
		id: string;
		processed: boolean;
		now: string;
	},
): Promise<void> {
	await db
		.update(agentSessionEvents)
		.set(
			params.processed
				? { status: "processed", processedAt: params.now, claimedAt: null }
				: {
						status: sql`CASE WHEN ${agentSessionEvents.attempts} >= ${AGENT_SESSION_EVENT_MAX_ATTEMPTS} THEN 'failed' ELSE 'pending' END`,
						// A failed event keeps when it last failed, to space its retries.
						processedAt: sql`CASE WHEN ${agentSessionEvents.attempts} >= ${AGENT_SESSION_EVENT_MAX_ATTEMPTS} THEN ${params.now} ELSE NULL END`,
						claimedAt: null,
					},
		)
		.where(
			and(
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.id, params.id),
			),
		);
	// Processing filed requests and lessons the Office and Sessions screens show.
	if (params.processed)
		announceCommittedSupervisorChange(params.organizationId, "sessions");
}
