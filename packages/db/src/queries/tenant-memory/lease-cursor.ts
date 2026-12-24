import { and, asc, eq, gt, isNull, lte, or } from "drizzle-orm";
import type { DbClient } from "../../client";

import {
	type GraphProjectionOutboxEvent,
	graphProjectionConsumers,
	graphProjectionOutbox,
} from "../../schema/graph-projection";

import {
	boundGraphProjectionBatchLimit,
	GRAPH_PROJECTION_BATCH_SIZE,
	GRAPH_PROJECTION_LEASE_MS,
} from "../graph-projection/lease-cursor";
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
 */
export async function readGraphProjectionBatch(
	db: DbClient,
	organizationId: string,
	afterSequence: number,
	limit = GRAPH_PROJECTION_BATCH_SIZE,
): Promise<GraphProjectionOutboxEvent[]> {
	return db
		.select()
		.from(graphProjectionOutbox)
		.where(
			and(
				eq(graphProjectionOutbox.organizationId, organizationId),
				gt(graphProjectionOutbox.sequence, afterSequence),
			),
		)
		.orderBy(asc(graphProjectionOutbox.sequence))
		.limit(boundGraphProjectionBatchLimit(limit));
}

/**
 * Advance monotonically only while the caller still owns an unexpired lease.
 *
 * The lease fence and optional expected cursor are evaluated in the same D1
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
