import type { WorkflowStepConfig } from "cloudflare:workers";
import type { DbClient } from "@tedix/db/client";
import { recordGraphProjectionFailure } from "@tedix/db/queries/graph-projection/lease-cursor";
import type { GraphProjectionOutboxEvent } from "@tedix/db/schema/graph-projection";
import {
	safeErrorClassification,
	safeExceptionTopology,
} from "../lib/safe-log-metadata";
import type {
	GraphProjectionDrainEngineInput,
	GraphProjectionDrainStop,
} from "./graph-projection-drain-engine";

/** The durable Workflow step configuration, shared verbatim with `step.do`. */
export type GraphProjectionStepOptions = WorkflowStepConfig;

/**
 * One unit of drain work.
 *
 * The Workflow adapter runs this as `step.do`, so every body handed to it must
 * be **re-runnable** and must resolve to a JSON-serializable value. The engine
 * keeps that contract by construction:
 *
 * - `read-initial-cursor` and `plan-*` are pure reads; the plan freezes the
 *   time-dependent prefix so a replay never re-evaluates `nextAttemptAt`
 *   against a later wall clock.
 * - `hydrate-*` re-reads canonical rows; re-reading is free of side effects.
 * - `project-*` renews the lease and replays the phased MERGE batch, which is
 *   idempotent in Neo4j; a second run of the same batch converges to the same
 *   graph.
 * - `checkpoint-*` is a lease-fenced CAS from the planned cursor that also
 *   admits a cursor already sitting at the sequence being advanced to, so a
 *   replay of an advance that already committed reports its own outcome rather
 *   than fencing itself out.
 * - the failure-recording and release steps are the only ones with a
 *   non-idempotent effect (`attemptCount` is incremented per run). They are
 *   terminal: the engine returns immediately afterwards, so a retry of the
 *   enclosing step is the only way to re-enter them, and spending one extra
 *   retry attempt on an event that is already failing is the safe direction.
 */
export type GraphProjectionStepRunner = <T>(
	name: string,
	options: GraphProjectionStepOptions,
	body: () => Promise<T>,
) => Promise<T>;

/** The inline runner: no durability, no serialization, same call order. */
export const runGraphProjectionStepInline: GraphProjectionStepRunner = (
	_name,
	_options,
	body,
) => body();

export const READ_STEP: GraphProjectionStepOptions = {
	retries: { limit: 3, delay: "2 seconds" },
	timeout: "30 seconds",
};
export const PROJECT_STEP: GraphProjectionStepOptions = {
	retries: { limit: 5, delay: "5 seconds" },
	timeout: "5 minutes",
};
export const CHECKPOINT_STEP: GraphProjectionStepOptions = {
	retries: { limit: 5, delay: "2 seconds" },
	timeout: "30 seconds",
};
export const RECORD_STEP: GraphProjectionStepOptions = {
	retries: { limit: 3, delay: "2 seconds" },
	timeout: "1 minute",
};

/**
 * Thrown by a hydrator that knows which outbox events are responsible.
 *
 * The inline drain hydrates event by event and can name the exact offender;
 * the Workflow hydrates the batch in one D1 round trip and cannot, so its
 * failure retains every coalesced event. Both go through the same engine path.
 */
export class GraphProjectionHydrationError extends Error {
	readonly failedEvents: readonly GraphProjectionOutboxEvent[];

	constructor(
		cause: unknown,
		failedEvents: readonly GraphProjectionOutboxEvent[],
	) {
		super(cause instanceof Error ? cause.message : String(cause));
		this.name = "GraphProjectionHydrationError";
		this.cause = cause;
		this.failedEvents = failedEvents;
	}
}

export async function recordBatchFailure(
	db: DbClient,
	events: readonly GraphProjectionOutboxEvent[],
	error: unknown,
): Promise<void> {
	for (const event of events) {
		await recordGraphProjectionFailure(db, event, error);
	}
}

/**
 * Abort after a coordination failure. The lease is already unusable, so a
 * failure to release it is logged rather than replacing the original cause.
 */
export async function abortForCoordination(
	input: GraphProjectionDrainEngineInput,
	stop: GraphProjectionDrainStop,
	stepName: string,
	cursor: number,
): Promise<GraphProjectionDrainStop> {
	if (!input.onAbort) return stop;
	const runStep = input.runStep ?? runGraphProjectionStepInline;
	try {
		await runStep(stepName, READ_STEP, () => input.onAbort!(stop, { cursor }));
	} catch (abortError) {
		console.warn(
			"Failed to finalize graph projection lease after a coordination failure",
			{
				exception: safeExceptionTopology(abortError),
				...safeErrorClassification(abortError),
			},
		);
	}
	return stop;
}
