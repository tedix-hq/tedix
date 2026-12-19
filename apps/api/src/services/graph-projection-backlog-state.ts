import type { GraphProjectionBacklogStats } from "@tedix/db/queries/graph-projection/backlog";
import type { GraphProjectionReadState } from "@tedix/db/queries/graph-projection/readiness";

/** The stored-state conditions a projection must meet before parity can certify it. */
export function projectionBacklogState(
	readiness: GraphProjectionReadState | null,
	backlog: GraphProjectionBacklogStats,
) {
	const caughtUp =
		backlog.pendingCount === 0 && backlog.cursor >= backlog.highWaterSequence;
	const baselineComplete =
		readiness?.repairPhase === "complete" &&
		readiness.repairHighWater !== null &&
		backlog.cursor >= readiness.repairHighWater;
	const generationPresent = Boolean(readiness?.projectionEpoch);
	const poisoned = backlog.poisonedCount > 0;
	return {
		caughtUp,
		baselineComplete,
		generationPresent,
		poisoned,
		certifiable: caughtUp && baselineComplete && generationPresent && !poisoned,
	};
}
