import type { WorkflowStep } from "cloudflare:workers";
import { releaseGraphProjectionLease } from "@tedix/db/queries/graph-projection/lease-cursor";
import { setGraphProjectionReadiness } from "@tedix/db/queries/graph-projection/readiness";
import {
	type GraphProjectionDrainEngineInput,
	type GraphProjectionDrainStop,
	type GraphProjectionStepRunner,
	runGraphProjectionDrain,
} from "../services/graph-projection-drain-engine";
import { hydrateGraphProjectionBatch } from "./graph-projection-drain-hydration";

/**
 * The readiness reason a stop publishes, or `null` when the stop is pure
 * coordination. A lost lease or a fenced cursor says nothing about the
 * projection's data, so it must not mark the organization degraded.
 */
function degradedReadinessReason(
	stop: GraphProjectionDrainStop,
): string | null {
	if (stop.kind === "hydration_failed") {
		return stop.error instanceof Error
			? `projection_hydration_failed:${stop.error.message}`.slice(0, 1000)
			: "projection_hydration_failed";
	}
	if (stop.kind === "projection_failed") {
		return `projection_write_failed:${stop.error.message}`.slice(0, 1000);
	}
	return null;
}

type DrainBatchInput = Pick<
	GraphProjectionDrainEngineInput,
	"db" | "organizationId" | "leaseToken" | "maxBatches" | "project"
> & {
	step: WorkflowStep;
	projectionEpoch: string;
};

export async function drainGraphProjectionBatches({
	db,
	organizationId,
	leaseToken,
	maxBatches,
	project,
	step,
	projectionEpoch,
}: DrainBatchInput) {
	const runStep: GraphProjectionStepRunner = (name, options, body) =>
		// Engine results are plain JSON. The cast avoids instantiating
		// Workflows' recursive Serializable type for every step body.
		step.do(name, options, body as () => Promise<never>);
	const drain = await runGraphProjectionDrain({
		db,
		organizationId,
		leaseToken,
		maxBatches,
		runStep,
		hydrate: (events) =>
			hydrateGraphProjectionBatch(db, events, projectionEpoch),
		project,
		onAbort: async (stop, context) => {
			const reason = degradedReadinessReason(stop);
			if (reason) {
				await setGraphProjectionReadiness(db, {
					organizationId,
					state: "degraded",
					reason,
					projectionEpoch,
					persistedWatermark: context.cursor,
				});
			}
			await releaseGraphProjectionLease(db, organizationId, leaseToken);
		},
	});

	// The engine has already run abort handling. Fail the Workflow so it is
	// retried rather than certifying a projection that did not catch up.
	switch (drain.stop.kind) {
		case "drained":
		case "retry_backoff":
		case "batch_budget":
			return drain;
		case "hydration_failed":
		case "coordination_failed":
		case "projection_failed":
			throw drain.stop.error;
		case "lease_lost":
			throw new Error(
				drain.stop.phase === "project"
					? "graph projection lease was lost before projection"
					: "graph projection lease was lost",
			);
		case "cursor_fenced":
			throw new Error("graph projection cursor checkpoint was fenced");
	}
}
