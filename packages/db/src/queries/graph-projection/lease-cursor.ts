import { and, asc, eq, gt, isNull, lte, max, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	graphProjectionConsumers,
	graphProjectionOutbox,
} from "../../schema-pg/tables/memory";

import {
	type GraphProjectionEntityKind,
	type GraphProjectionOutboxEvent,
} from "../../schema/graph-projection";

export const GRAPH_PROJECTION_BATCH_SIZE = 100;
const GRAPH_PROJECTION_MAX_BATCH_SIZE = 500;
const GRAPH_PROJECTION_MAX_ATTEMPTS = 8;
export const GRAPH_PROJECTION_LEASE_MS = 15 * 60 * 1000;
const OPEN_WRITER_POLL_MS = 100;
const OPEN_WRITER_WAIT_MS = 10_000;

export function boundGraphProjectionBatchLimit(limit: number): number {
	if (!Number.isFinite(limit)) return GRAPH_PROJECTION_BATCH_SIZE;
	return Math.max(
		1,
		Math.min(GRAPH_PROJECTION_MAX_BATCH_SIZE, Math.trunc(limit)),
	);
}

export async function getGraphProjectionCursor(
	db: DbClient,
	organizationId: string,
): Promise<number> {
	const [row] = await db
		.select({
			lastProjectedSequence: graphProjectionConsumers.lastProjectedSequence,
		})
		.from(graphProjectionConsumers)
		.where(eq(graphProjectionConsumers.organizationId, organizationId))
		.limit(1);
	return row?.lastProjectedSequence ?? 0;
}

/** Transactions that have written to the outbox and not ended yet. */
async function openOutboxWriters(db: DbClient): Promise<string[]> {
	const rows = await db.all<{ writer: string }>(sql`
		SELECT DISTINCT virtualtransaction AS writer
		FROM pg_locks
		WHERE locktype = 'relation'
			AND relation = ${"graph_projection_outbox"}::regclass
			AND mode = 'RowExclusiveLock'
			AND granted
			AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
	`);
	return rows.map((row) => row.writer);
}

/**
 * Sequences are assigned when a row is written, not when it commits, so a
 * visible event can have an earlier one still inside an open transaction. A
 * cursor moved past that gap would lose the earlier event for good.
 *
 * A writer locks the outbox before it takes a sequence. Once the transactions
 * holding that lock now have ended, every event up to a sequence the caller
 * has already seen is visible. Later writers can only take higher sequences,
 * so they are not waited for. Returns false when one stays open too long.
 */
async function outboxWritersSettled(db: DbClient): Promise<boolean> {
	const deadline = Date.now() + OPEN_WRITER_WAIT_MS;
	let waitingFor = await openOutboxWriters(db);
	while (waitingFor.length > 0) {
		if (Date.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, OPEN_WRITER_POLL_MS));
		const open = new Set(await openOutboxWriters(db));
		waitingFor = waitingFor.filter((writer) => open.has(writer));
	}
	return true;
}

/** The last sequence that has no earlier event still waiting to commit. */
export async function getGraphProjectionHighWater(
	db: DbClient,
	organizationId: string,
): Promise<number> {
	const [row] = await db
		.select({ sequence: max(graphProjectionOutbox.sequence) })
		.from(graphProjectionOutbox)
		.where(eq(graphProjectionOutbox.organizationId, organizationId));
	if (row?.sequence == null) return 0;
	if (!(await outboxWritersSettled(db)))
		throw new Error("Graph projection outbox has a write that is still open");
	return row.sequence;
}

/**
 * Acquire one organization lease by compare-and-swap. A Workflow retry may
 * reacquire its own token, while a different live token is never displaced.
 */
export async function acquireGraphProjectionLease(
	db: DbClient,
	organizationId: string,
	leaseToken: string,
	leaseMs = GRAPH_PROJECTION_LEASE_MS,
): Promise<boolean> {
	const now = new Date();
	const nowIso = now.toISOString();
	const leaseUntil = new Date(
		now.getTime() + Math.max(1, Math.trunc(leaseMs)),
	).toISOString();
	const insert = db
		.insert(graphProjectionConsumers)
		.values({
			organizationId,
			lastProjectedSequence: 0,
			updatedAt: nowIso,
		})
		.onConflictDoNothing();
	const claim = db
		.update(graphProjectionConsumers)
		.set({ leaseToken, leaseUntil, updatedAt: nowIso })
		.where(
			and(
				eq(graphProjectionConsumers.organizationId, organizationId),
				or(
					isNull(graphProjectionConsumers.leaseUntil),
					lte(graphProjectionConsumers.leaseUntil, nowIso),
					eq(graphProjectionConsumers.leaseToken, leaseToken),
				),
			),
		)
		.returning({ leaseToken: graphProjectionConsumers.leaseToken });
	const [, rows] = await db.batch([insert, claim]);
	return rows[0]?.leaseToken === leaseToken;
}

export async function renewGraphProjectionLease(
	db: DbClient,
	organizationId: string,
	leaseToken: string,
	leaseMs = GRAPH_PROJECTION_LEASE_MS,
): Promise<boolean> {
	const now = new Date();
	const rows = await db
		.update(graphProjectionConsumers)
		.set({
			leaseUntil: new Date(
				now.getTime() + Math.max(1, Math.trunc(leaseMs)),
			).toISOString(),
			updatedAt: now.toISOString(),
		})
		.where(
			and(
				eq(graphProjectionConsumers.organizationId, organizationId),
				eq(graphProjectionConsumers.leaseToken, leaseToken),
			),
		)
		.returning({ leaseToken: graphProjectionConsumers.leaseToken });
	return rows[0]?.leaseToken === leaseToken;
}

export async function releaseGraphProjectionLease(
	db: DbClient,
	organizationId: string,
	leaseToken: string,
): Promise<void> {
	await db
		.update(graphProjectionConsumers)
		.set({
			leaseToken: null,
			leaseUntil: null,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(graphProjectionConsumers.organizationId, organizationId),
				eq(graphProjectionConsumers.leaseToken, leaseToken),
			),
		);
}

/**
 * Read the strict sequence prefix after `afterSequence`. Retry and poison
 * filters deliberately do not appear here: the first blocked event must remain
 * visible so the Workflow cannot acknowledge a later event past it.
 *
 * Returns nothing while an earlier event may still be uncommitted; the backlog
 * stays pending and the next drain reads it.
 */
export async function readGraphProjectionBatch(
	db: DbClient,
	organizationId: string,
	afterSequence: number,
	limit = GRAPH_PROJECTION_BATCH_SIZE,
): Promise<GraphProjectionOutboxEvent[]> {
	const pending = and(
		eq(graphProjectionOutbox.organizationId, organizationId),
		gt(graphProjectionOutbox.sequence, afterSequence),
	);
	const visible = await db
		.select({ sequence: graphProjectionOutbox.sequence })
		.from(graphProjectionOutbox)
		.where(pending)
		.orderBy(asc(graphProjectionOutbox.sequence))
		.limit(boundGraphProjectionBatchLimit(limit));
	const ceiling = visible.at(-1)?.sequence;
	if (ceiling === undefined) return [];
	if (!(await outboxWritersSettled(db))) {
		console.warn("Graph projection waits for an open outbox write", {
			organizationId,
			afterSequence,
		});
		return [];
	}
	return db
		.select()
		.from(graphProjectionOutbox)
		.where(and(pending, lte(graphProjectionOutbox.sequence, ceiling)))
		.orderBy(asc(graphProjectionOutbox.sequence))
		.limit(boundGraphProjectionBatchLimit(limit));
}

/**
 * Advance monotonically only while the caller still owns an unexpired lease.
 *
 * The lease fence and optional expected cursor are evaluated in the same
 * update that acknowledges the verified Neo4j batch. A stale Workflow can
 * therefore never advance after another worker has acquired the organization.
 *
 * `expectedCursor` also admits a cursor already sitting at `sequence`, which
 * makes the acknowledgement re-runnable: a durable Workflow step that
 * committed this exact advance and was then replayed sees its own outcome
 * rather than a fence. Nothing else is admitted — the lease token still has to
 * match, the lease still has to be unexpired, and the cursor still only moves
 * forward — and only the lease holder can have produced that state.
 */
export async function advanceGraphProjectionCursor(
	db: DbClient,
	organizationId: string,
	leaseToken: string,
	sequence: number,
	options?: { expectedCursor?: number },
): Promise<boolean> {
	const now = new Date().toISOString();
	const rows = await db
		.update(graphProjectionConsumers)
		.set({
			lastProjectedSequence: sequence,
			lastSuccessAt: now,
			lastError: null,
			updatedAt: now,
		})
		.where(
			and(
				eq(graphProjectionConsumers.organizationId, organizationId),
				eq(graphProjectionConsumers.leaseToken, leaseToken),
				gt(graphProjectionConsumers.leaseUntil, now),
				lte(graphProjectionConsumers.lastProjectedSequence, sequence),
				options?.expectedCursor === undefined
					? undefined
					: or(
							eq(
								graphProjectionConsumers.lastProjectedSequence,
								options.expectedCursor,
							),
							eq(graphProjectionConsumers.lastProjectedSequence, sequence),
						),
			),
		)
		.returning({
			lastProjectedSequence: graphProjectionConsumers.lastProjectedSequence,
		});
	return rows[0]?.lastProjectedSequence === sequence;
}

export async function recordGraphProjectionFailure(
	db: DbClient,
	event: GraphProjectionOutboxEvent,
	error: unknown,
): Promise<void> {
	const attemptCount = event.attemptCount + 1;
	const poisoned = attemptCount >= GRAPH_PROJECTION_MAX_ATTEMPTS;
	const message = error instanceof Error ? error.message : String(error);
	const delaySeconds = Math.min(3600, 2 ** Math.min(attemptCount, 10));
	const now = new Date();
	const nextAttemptAt = new Date(
		now.getTime() + delaySeconds * 1000,
	).toISOString();
	const eventUpdate = db
		.update(graphProjectionOutbox)
		.set({
			attemptCount,
			lastError: message.slice(0, 2000),
			nextAttemptAt,
			poisonedAt: poisoned ? now.toISOString() : null,
		})
		.where(eq(graphProjectionOutbox.sequence, event.sequence));
	const consumerUpdate = db
		.update(graphProjectionConsumers)
		.set({ lastError: message.slice(0, 2000), updatedAt: now.toISOString() })
		.where(eq(graphProjectionConsumers.organizationId, event.organizationId));
	await db.batch([eventUpdate, consumerUpdate]);
}

/**
 * Collapse redundant node mutations while preserving every ordered relation
 * event. Nodes stay ahead of relationships so an edge cannot race an endpoint
 * within a projection batch.
 */
export function coalesceGraphProjectionEvents(
	events: GraphProjectionOutboxEvent[],
): GraphProjectionOutboxEvent[] {
	const relationKinds = new Set<GraphProjectionEntityKind>([
		"edge",
		"tedi_expertise",
		"capability_link",
		"entity_resolution",
		"decision_edge",
	]);
	const latestNodes = new Map<string, GraphProjectionOutboxEvent>();
	const relations: GraphProjectionOutboxEvent[] = [];
	for (const event of events) {
		if (relationKinds.has(event.entityKind)) {
			relations.push(event);
			continue;
		}
		latestNodes.set(`${event.entityKind}:${event.entityId}`, event);
	}
	return [
		...[...latestNodes.values()].sort((a, b) => a.sequence - b.sequence),
		...relations.sort((a, b) => a.sequence - b.sequence),
	];
}
