/**
 * D1 -> Neo4j projection drain for a single request.
 *
 * The outbox cursor is strict per organization: any retry/poison event blocks
 * later acknowledgement.
 */
import type { DbClient } from "@tedix/db/client";
import {
	acquireGraphProjectionLease,
	releaseGraphProjectionLease,
} from "@tedix/db/queries/graph-projection/lease-cursor";
import { getGraphProjectionReadState } from "@tedix/db/queries/graph-projection/readiness";
import type { GraphWriter } from "../integrations/graph-db/graph-writer";
import { processProjectionBatch } from "../integrations/graph-db/projection-batch";
import { runGraphProjectionDrain } from "./graph-projection-drain-engine";
import {
	type GraphProjectionExtensionHydrator,
	hydrateDirectDrainBatch,
} from "./graph-projection-hydrate";

const DEFAULT_BATCH_SIZE = 100;
/**
 * The inline drain runs inside one request and holds its lease for a single
 * batch, so it takes a much shorter lease than the durable Workflow's default.
 * A stalled request therefore frees the organization in five minutes, not
 * fifteen.
 */
const DIRECT_DRAIN_LEASE_MS = 300_000;
export type GraphProjectionDrainResult = {
	organizationId: string;
	acquired: boolean;
	processed: number;
	cursorBefore: number;
	cursorAfter: number;
	highWaterSequence: number | null;
	blocked:
		| null
		| "leased"
		| "retry_backoff"
		| "projection_error"
		| "lease_lost"
		| "epoch_changed";
	failedSequence: number | null;
};

/**
 * The inline drain: one bounded batch inside a `graph.sync` request.
 *
 * Batching, cursor advancement and lease fencing come from the shared engine —
 * the same one the durable Workflow runs, only with each unit executed
 * directly instead of as a `step.do`. This function owns the parts that are
 * genuinely request-shaped: a short lease, the projection-epoch guard, and a
 * result the router can report without throwing.
 */
export async function drainGraphProjectionOrganization(input: {
	db: DbClient;
	writer: GraphWriter;
	organizationId: string;
	projectionEpoch: string;
	batchSize?: number;
	now?: Date;
	extensionHydrator?: GraphProjectionExtensionHydrator;
}): Promise<GraphProjectionDrainResult> {
	const projectionEpoch = input.projectionEpoch.trim();
	if (projectionEpoch.length === 0) {
		throw new Error(
			"Direct graph projection drain requires a stable projectionEpoch",
		);
	}
	const leaseToken = crypto.randomUUID();
	const acquired = await acquireGraphProjectionLease(
		input.db,
		input.organizationId,
		leaseToken,
		DIRECT_DRAIN_LEASE_MS,
	);
	if (!acquired) {
		return {
			organizationId: input.organizationId,
			acquired: false,
			processed: 0,
			cursorBefore: 0,
			cursorAfter: 0,
			highWaterSequence: null,
			blocked: "leased",
			failedSequence: null,
		};
	}

	try {
		const readiness = await getGraphProjectionReadState(
			input.db,
			input.organizationId,
		);
		if (readiness?.projectionEpoch !== projectionEpoch) {
			return {
				organizationId: input.organizationId,
				acquired: true,
				processed: 0,
				cursorBefore: 0,
				cursorAfter: 0,
				highWaterSequence: null,
				blocked: "epoch_changed",
				failedSequence: null,
			};
		}
		const nowMs = (input.now ?? new Date()).getTime();
		const run = await runGraphProjectionDrain({
			db: input.db,
			organizationId: input.organizationId,
			leaseToken,
			leaseMs: DIRECT_DRAIN_LEASE_MS,
			batchSize: input.batchSize ?? DEFAULT_BATCH_SIZE,
			// One batch per request. Remaining backlog stays durable for the
			// Workflow or the next sync request; the router loops if it has budget.
			maxBatches: 1,
			now: () => nowMs,
			hydrate: (events) =>
				hydrateDirectDrainBatch({
					db: input.db,
					organizationId: input.organizationId,
					events,
					projectionEpoch,
					extensionHydrator: input.extensionHydrator,
				}),
			project: (events) => processProjectionBatch(events, input.writer),
		});
		const result = {
			organizationId: input.organizationId,
			acquired: true as const,
			processed: run.processed,
			cursorBefore: run.cursorBefore,
			cursorAfter: run.cursor,
			highWaterSequence: run.highWaterSequence,
		};
		switch (run.stop.kind) {
			case "drained":
			case "batch_budget":
				return { ...result, blocked: null, failedSequence: null };
			case "retry_backoff":
				return {
					...result,
					blocked: "retry_backoff",
					failedSequence: run.stop.headSequence,
				};
			case "hydration_failed":
			case "projection_failed":
				return {
					...result,
					blocked: "projection_error",
					failedSequence: run.stop.failedSequence,
				};
			case "lease_lost":
			case "cursor_fenced":
				return { ...result, blocked: "lease_lost", failedSequence: null };
			case "coordination_failed":
				// A lease-store or D1 failure is not an outbox condition the router
				// can report as blocked progress; surface it as the error it is.
				throw run.stop.error;
		}
	} finally {
		await releaseGraphProjectionLease(
			input.db,
			input.organizationId,
			leaseToken,
		);
	}
}
