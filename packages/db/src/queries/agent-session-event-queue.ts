import {
	and,
	asc,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	lt,
	lte,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { coreStore, insertionSequence } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	type AgentSessionEventRow,
	agentSessionEvents as d1AgentSessionEvents,
} from "../schema/agent-session-requests";
import { sessionAlias } from "./agent-session-request-helpers";
import type { AgentSessionRequestOwner } from "./agent-session-requests";
import { failedEventDueForRetry } from "./agent-session-retry";

/** A processing lease older than this may be taken over. */
const EVENT_LEASE_MS = 2 * 60_000;
/** Attempts before an event is left as failed. */
const AGENT_SESSION_EVENT_MAX_ATTEMPTS = 3;

/** Pending retries and leases preserve order; terminal failures do not block the session. */
function noEarlierPendingEvent(db: DbQueryClient) {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const earlier = sessionAlias(db, agentSessionEvents, "earlier_session_event");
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
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const stale = new Date(Date.parse(now) - EVENT_LEASE_MS).toISOString();
	if (coreStore(db) === "postgres")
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

	const first = db
		.select({
			organizationId: agentSessionEvents.organizationId,
			userId: agentSessionEvents.userId,
		})
		.from(agentSessionEvents)
		.orderBy(agentSessionEvents.organizationId, agentSessionEvents.userId)
		.limit(1)
		.as("first_owner");
	const next = sessionAlias(db, agentSessionEvents, "next_owner");
	const successor = db
		.select({ id: agentSessionEvents.id })
		.from(agentSessionEvents)
		.where(
			and(
				eq(agentSessionEvents.organizationId, sql`owners.organization_id`),
				gt(agentSessionEvents.userId, sql`owners.user_id`),
			),
		)
		.orderBy(agentSessionEvents.userId)
		.limit(1);
	const nextOrganization = db
		.select({ id: agentSessionEvents.id })
		.from(agentSessionEvents)
		.where(gt(agentSessionEvents.organizationId, sql`owners.organization_id`))
		.orderBy(agentSessionEvents.organizationId, agentSessionEvents.userId)
		.limit(1);
	// SQLite permits self-referencing WITH without the optional RECURSIVE keyword.
	const owners = db.$with("owners").as(
		db
			.select({ organizationId: first.organizationId, userId: first.userId })
			.from(first)
			.unionAll(
				db
					.select({ organizationId: next.organizationId, userId: next.userId })
					.from(sql`owners`)
					.innerJoin(
						next,
						eq(next.id, sql`coalesce((${successor}), (${nextOrganization}))`),
					),
			),
	);
	return db
		.with(owners)
		.select({ organizationId: owners.organizationId, userId: owners.userId })
		.from(owners)
		.where(
			or(
				exists(
					db
						.select({ id: agentSessionEvents.id })
						.from(agentSessionEvents)
						.where(
							and(
								eq(agentSessionEvents.organizationId, owners.organizationId),
								eq(agentSessionEvents.userId, owners.userId),
								eq(agentSessionEvents.status, "pending"),
								or(
									isNull(agentSessionEvents.claimedAt),
									lt(agentSessionEvents.claimedAt, stale),
								),
							),
						)
						.limit(1),
				),
				exists(
					db
						.select({ id: agentSessionEvents.id })
						.from(agentSessionEvents)
						.where(
							and(
								eq(agentSessionEvents.organizationId, owners.organizationId),
								eq(agentSessionEvents.userId, owners.userId),
								failedEventDueForRetry(db, now),
							),
						)
						.limit(1),
				),
			),
		)
		.limit(100);
}

/** The caller's first pending event per session, including stale leases. */
export async function listPendingAgentSessionEvents(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & { limit: number; now: string },
): Promise<AgentSessionEventRow[]> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const stale = new Date(Date.parse(params.now) - EVENT_LEASE_MS).toISOString();
	const owner = and(
		eq(agentSessionEvents.organizationId, params.organizationId),
		eq(agentSessionEvents.userId, params.userId),
	);
	const pendingOwner = and(owner, eq(agentSessionEvents.status, "pending"));
	if (coreStore(db) === "postgres")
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

	const first = db
		.select({
			harness: agentSessionEvents.harness,
			sessionKey: agentSessionEvents.sessionKey,
		})
		.from(agentSessionEvents)
		.where(pendingOwner)
		.orderBy(agentSessionEvents.harness, agentSessionEvents.sessionKey)
		.limit(1)
		.as("first_session");
	const next = sessionAlias(db, agentSessionEvents, "next_session");
	const successor = db
		.select({ id: agentSessionEvents.id })
		.from(agentSessionEvents)
		.where(
			and(
				pendingOwner,
				eq(agentSessionEvents.harness, sql`sessions.harness`),
				gt(agentSessionEvents.sessionKey, sql`sessions.session_key`),
			),
		)
		.orderBy(agentSessionEvents.sessionKey)
		.limit(1);
	// SQLite only bounds the first column of a correlated tuple range.
	// Split the seek so same-harness history is skipped by session_key too.
	const nextHarness = db
		.select({ id: agentSessionEvents.id })
		.from(agentSessionEvents)
		.where(
			and(pendingOwner, gt(agentSessionEvents.harness, sql`sessions.harness`)),
		)
		.orderBy(agentSessionEvents.harness, agentSessionEvents.sessionKey)
		.limit(1);
	// Seek past each session's entire history, then inspect only its pending head.
	const sessions = db.$with("sessions").as(
		db
			.select({ harness: first.harness, sessionKey: first.sessionKey })
			.from(first)
			.unionAll(
				db
					.select({ harness: next.harness, sessionKey: next.sessionKey })
					.from(sql`sessions`)
					.innerJoin(
						next,
						eq(next.id, sql`coalesce((${successor}), (${nextHarness}))`),
					),
			),
	);
	const head = db
		.select({ rowid: insertionSequence(db, agentSessionEvents) })
		.from(agentSessionEvents)
		.where(
			and(
				owner,
				eq(agentSessionEvents.harness, sessions.harness),
				eq(agentSessionEvents.sessionKey, sessions.sessionKey),
				eq(agentSessionEvents.status, "pending"),
			),
		)
		.orderBy(agentSessionEvents.sourceAt, agentSessionEvents.id)
		.limit(1);
	const heads = db
		.with(sessions)
		.select({ rowid: sql<number>`(${head})` })
		.from(sessions);
	return db
		.select()
		.from(agentSessionEvents)
		.where(
			and(
				// bound-params: heads is a SQL subquery with fixed owner bindings, not a parameter list.
				inArray(insertionSequence(db, agentSessionEvents), heads),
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
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const stale = new Date(Date.parse(params.now) - EVENT_LEASE_MS).toISOString();
	const target = db
		.select({ rowid: insertionSequence(db, agentSessionEvents) })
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
				sql`${insertionSequence(db, agentSessionEvents)} = (${target})`,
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
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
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
}
