import {
	and,
	eq,
	exists,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lte,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { anyIds, coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { chunkForBoundParams } from "../utils/batch";
import {
	agentSessionEvents as d1AgentSessionEvents,
	agentSessionRequests as d1AgentSessionRequests,
} from "../schema/agent-session-requests";
import { type WorkAgentSessionHarness } from "../schema/work-agent-sessions";
import { sessionAlias } from "./agent-session-request-helpers";
import type { AgentSessionRequestOwner } from "./agent-session-requests";

/** Most events one upload may carry. */
const AGENT_SESSION_EVENT_BATCH_LIMIT = 20;
/** A failed event rests this long before the schedule retries it. */
const FAILED_EVENT_RETRY_REST_MS = 60 * 60_000;
/** The schedule stops retrying a failed event this long after it happened. */
const FAILED_EVENT_RETRY_WINDOW_MS = 3 * 24 * 60 * 60_000;

/**
 * Retries never rewind a session past later completed or leased work.
 *
 * Only a claim sets claimed_at, only on a pending row, and every settle
 * clears it, so "leased" means pending with claimed_at. Naming both statuses
 * and the source_at lower bound lets the per-session index seek instead of
 * reading the whole session for every failed candidate (about 90k rows a call
 * in production on 21 Nov 2026).
 */
function noLaterSettledEvent(db: DbQueryClient) {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const later = sessionAlias(db, agentSessionEvents, "later_session_event");
	return notExists(
		db
			.select({ id: later.id })
			.from(later)
			.where(
				and(
					eq(later.organizationId, agentSessionEvents.organizationId),
					eq(later.userId, agentSessionEvents.userId),
					eq(later.harness, agentSessionEvents.harness),
					eq(later.sessionKey, agentSessionEvents.sessionKey),
					inArray(later.status, ["processed", "pending"]),
					gte(later.sourceAt, agentSessionEvents.sourceAt),
					or(eq(later.status, "processed"), isNotNull(later.claimedAt)),
					or(
						gt(later.sourceAt, agentSessionEvents.sourceAt),
						gt(later.id, agentSessionEvents.id),
					),
				),
			),
	);
}

/**
 * A failed event the schedule may retry: its last attempt (kept in
 * processed_at) has rested, and it is recent enough to bound the retries.
 */
export function failedEventDueForRetry(db: DbQueryClient, now: string) {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const at = Date.parse(now);
	return and(
		eq(agentSessionEvents.status, "failed"),
		gte(
			agentSessionEvents.sourceAt,
			new Date(at - FAILED_EVENT_RETRY_WINDOW_MS).toISOString(),
		),
		or(
			isNull(agentSessionEvents.processedAt),
			lte(
				agentSessionEvents.processedAt,
				new Date(at - FAILED_EVENT_RETRY_REST_MS).toISOString(),
			),
		),
		noLaterSettledEvent(db),
	);
}

/**
 * Give the owner's failed events one more attempt each, without a client
 * flag. With `session` (a new upload arrived there): every failed event of
 * that session, so it runs before the new one. Otherwise: recent failed
 * events whose last attempt has rested. Returns events made pending.
 */
export async function requeueFailedAgentSessionEvents(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & {
		now: string;
		session?: { harness: WorkAgentSessionHarness; sessionKey: string };
	},
): Promise<number> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const rows = await db
		.update(agentSessionEvents)
		.set({ status: "pending", claimedAt: null })
		.where(
			and(
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				params.session
					? and(
							eq(agentSessionEvents.harness, params.session.harness),
							eq(agentSessionEvents.sessionKey, params.session.sessionKey),
							eq(agentSessionEvents.status, "failed"),
							noLaterSettledEvent(db),
						)
					: failedEventDueForRetry(db, params.now),
			),
		)
		.returning({ id: agentSessionEvents.id });
	return rows.length;
}

/** Stored events that are not in the ledger yet: pending or failed. */
export async function countUnprocessedAgentSessionEvents(
	db: DbQueryClient,
	params: AgentSessionRequestOwner,
): Promise<number> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const [row] = await db
		.select({ count: sql<number>`count(*)`.mapWith(Number) })
		.from(agentSessionEvents)
		.where(
			and(
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				inArray(agentSessionEvents.status, ["pending", "failed"]),
			),
		);
	return row?.count ?? 0;
}

export async function retryFailedAgentSessionEvents(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & { sourceKeys: readonly string[] },
): Promise<number> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	let retried = 0;
	for (const keys of chunkForBoundParams(
		[...params.sourceKeys],
		coreStore(db) === "postgres"
			? Math.max(1, params.sourceKeys.length)
			: AGENT_SESSION_EVENT_BATCH_LIMIT,
	)) {
		const rows = await db
			.update(agentSessionEvents)
			.set({
				status: "pending",
				bodyArchivedAt: null,
				attempts: 0,
				claimedAt: null,
				processedAt: null,
			})
			.where(
				and(
					eq(agentSessionEvents.organizationId, params.organizationId),
					eq(agentSessionEvents.userId, params.userId),
					anyIds(db, agentSessionEvents.sourceKey, keys),
					eq(agentSessionEvents.status, "failed"),
					noLaterSettledEvent(db),
				),
			)
			.returning({ id: agentSessionEvents.id });
		retried += rows.length;
	}
	return retried;
}

export interface RebuildFailedAgentSessionParams extends AgentSessionRequestOwner {
	harness: WorkAgentSessionHarness;
	sessionKey: string;
	expectedEvents: number;
	expectedRequests: number;
}

/** Atomically discard a failed session's derived rows and replay its immutable events. */
export async function rebuildFailedAgentSession(
	db: DbQueryClient,
	params: RebuildFailedAgentSessionParams,
): Promise<number> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	const events = sessionAlias(db, agentSessionEvents, "rebuild_event");
	const requests = sessionAlias(db, agentSessionRequests, "rebuild_request");
	const eventScope = and(
		eq(events.organizationId, params.organizationId),
		eq(events.userId, params.userId),
		eq(events.harness, params.harness),
		eq(events.sessionKey, params.sessionKey),
	);
	const requestScope = and(
		eq(requests.organizationId, params.organizationId),
		eq(requests.userId, params.userId),
		eq(requests.harness, params.harness),
		eq(requests.sessionKey, params.sessionKey),
	);
	const ready = and(
		sql`(${db
			.select({ count: sql<number>`count(*)` })
			.from(events)
			.where(eventScope)}) = ${params.expectedEvents}`,
		exists(
			db
				.select({ id: events.id })
				.from(events)
				.where(and(eventScope, eq(events.status, "failed"))),
		),
		notExists(
			db
				.select({ id: events.id })
				.from(events)
				.where(and(eventScope, isNotNull(events.claimedAt))),
		),
	);
	if (coreStore(db) === "postgres") {
		const requestOwner = and(
			eq(agentSessionRequests.organizationId, params.organizationId),
			eq(agentSessionRequests.userId, params.userId),
			eq(agentSessionRequests.harness, params.harness),
			eq(agentSessionRequests.sessionKey, params.sessionKey),
		);
		const eventOwner = and(
			eq(agentSessionEvents.organizationId, params.organizationId),
			eq(agentSessionEvents.userId, params.userId),
			eq(agentSessionEvents.harness, params.harness),
			eq(agentSessionEvents.sessionKey, params.sessionKey),
		);
		const requestCount = db
			.select({ count: sql<number>`count(*)` })
			.from(requests)
			.where(requestScope);
		// Consume the DELETE receipt in the same statement; Postgres has no changes().
		const removed = db.$with("removed", { id: agentSessionRequests.id }).as(
			db
				.delete(agentSessionRequests)
				.where(
					and(
						requestOwner,
						ready,
						sql`(${requestCount}) = ${params.expectedRequests}`,
					),
				)
				.returning({ id: agentSessionRequests.id })
				.getSQL(),
		);
		const removedCount = db
			.select({ count: sql<number>`count(*)` })
			.from(removed);
		const reset = db.$with("reset", { id: agentSessionEvents.id }).as(
			db
				.update(agentSessionEvents)
				.set({
					status: "pending",
					bodyArchivedAt: null,
					attempts: 0,
					claimedAt: null,
					processedAt: null,
				})
				.where(
					and(
						eventOwner,
						ready,
						sql`(${requestCount}) = ${params.expectedRequests}`,
						sql`(${removedCount}) = ${params.expectedRequests}`,
					),
				)
				.returning({ id: agentSessionEvents.id })
				.getSQL(),
		);
		const [result] = await db
			.with(removed, reset)
			.select({
				count:
					sql<number>`CASE WHEN (${removedCount}) = ${params.expectedRequests} AND count(*) = ${params.expectedEvents} THEN count(*) ELSE 0 END`.mapWith(
						Number,
					),
			})
			.from(reset);
		return Number(result?.count ?? 0);
	}
	const [removed, reset] = await db.batch([
		db
			.delete(agentSessionRequests)
			.where(
				and(
					eq(agentSessionRequests.organizationId, params.organizationId),
					eq(agentSessionRequests.userId, params.userId),
					eq(agentSessionRequests.harness, params.harness),
					eq(agentSessionRequests.sessionKey, params.sessionKey),
					ready,
					sql`(${db
						.select({ count: sql<number>`count(*)` })
						.from(requests)
						.where(requestScope)}) = ${params.expectedRequests}`,
				),
			)
			.returning({ id: agentSessionRequests.id }),
		db
			.update(agentSessionEvents)
			.set({
				status: "pending",
				bodyArchivedAt: null,
				attempts: 0,
				claimedAt: null,
				processedAt: null,
			})
			.where(
				and(
					eq(agentSessionEvents.organizationId, params.organizationId),
					eq(agentSessionEvents.userId, params.userId),
					eq(agentSessionEvents.harness, params.harness),
					eq(agentSessionEvents.sessionKey, params.sessionKey),
					ready,
					// changes() is the immediately preceding DELETE within the atomic D1 batch.
					sql`changes() = ${params.expectedRequests}`,
					notExists(
						db.select({ id: requests.id }).from(requests).where(requestScope),
					),
				),
			)
			.returning({ id: agentSessionEvents.id }),
	]);
	return removed.length === params.expectedRequests &&
		reset.length === params.expectedEvents
		? reset.length
		: 0;
}
