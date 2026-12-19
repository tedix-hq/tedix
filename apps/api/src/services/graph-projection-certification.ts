import {
	clearGraphProjectionManagedCountAttempt,
	recordGraphProjectionManagedCountAttempt,
} from "@tedix/db/queries/graph-projection-health";
import {
	getGraphProjectionReadState,
	setGraphProjectionReadiness,
} from "@tedix/db/queries/graph-projection/readiness";
import { projectionBacklogState } from "./graph-projection-backlog-state";
import {
	type GraphProjectionInspection,
	type GraphProjectionInspectionInput,
	inspectGraphProjection,
} from "./graph-projection-inspection";

export async function certifyGraphProjection(
	input: GraphProjectionInspectionInput,
): Promise<GraphProjectionInspection> {
	const inspection = await inspectGraphProjection(input);
	const { backlog } = inspection;
	const {
		poisoned,
		caughtUp,
		baselineComplete,
		generationPresent,
		certifiable,
	} = projectionBacklogState(inspection.readiness, backlog);
	const ready =
		inspection.configured &&
		inspection.transportHealthy &&
		certifiable &&
		inspection.parityPasses;
	const state = ready
		? "ready"
		: poisoned || (!inspection.transportHealthy && inspection.configured)
			? "degraded"
			: inspection.configured
				? "catching_up"
				: "disabled";
	const reasons = [
		!inspection.configured ? "neo4j_not_configured" : null,
		inspection.configured && !inspection.transportHealthy
			? "neo4j_unreachable"
			: null,
		poisoned ? `poisoned_events:${backlog.poisonedCount}` : null,
		!caughtUp
			? `outbox_backlog:${backlog.pendingCount}@${backlog.cursor}/${backlog.highWaterSequence}`
			: null,
		!baselineComplete ? "baseline_repair_incomplete" : null,
		!generationPresent ? "projection_generation_missing" : null,
		!inspection.facts.passesGate ? "fact_parity_failed" : null,
		!inspection.edges.passesGate ? "edge_parity_failed" : null,
		!inspection.lifecycle.passesGate ? "lifecycle_parity_failed" : null,
		!inspection.managedCounts.passesGate ? "managed_count_parity_failed" : null,
		!inspection.schema.complete ? "neo4j_schema_incomplete" : null,
	].filter((reason): reason is string => Boolean(reason));
	const managedRelationKinds = new Set([
		"edges",
		"decisionOwners",
		"decisionCompletions",
		"tediExpertise",
		"capabilityLinks",
	]);
	const managedNodeCountMismatch = inspection.managedCounts.mismatches
		.filter((item) => !managedRelationKinds.has(item.kind))
		.reduce((sum, item) => sum + Math.abs(item.delta), 0);
	const managedEdgeCountMismatch = inspection.managedCounts.mismatches
		.filter((item) => managedRelationKinds.has(item.kind))
		.reduce((sum, item) => sum + Math.abs(item.delta), 0);
	await setGraphProjectionReadiness(input.db, {
		organizationId: input.organizationId,
		state,
		reason: ready ? null : reasons.join(","),
		persistedWatermark: backlog.cursor,
		nodeMismatchCount:
			inspection.facts.missingCount +
			inspection.facts.staleCount +
			managedNodeCountMismatch,
		edgeMismatchCount:
			inspection.edges.missingCount +
			inspection.edges.mismatchCount +
			managedEdgeCountMismatch,
		lifecycleMismatchCount:
			inspection.lifecycle.missingCount + inspection.lifecycle.mismatchCount,
		certified: ready,
	});
	if (input.managedCounts === "hourly") {
		const { source, compared, previous } = inspection.managedCountCheck;
		if (ready) {
			if (previous)
				await clearGraphProjectionManagedCountAttempt(
					input.db,
					input.organizationId,
				);
		} else if (source === "counted") {
			await recordGraphProjectionManagedCountAttempt(
				input.db,
				input.organizationId,
				{
					checkedAt: inspection.checkedAt,
					attempts: (previous?.attempts ?? 0) + 1,
					canonical: inspection.managedCounts.canonical,
					projected: inspection.managedCounts.projected,
					compared,
				},
			);
		}
	}
	return {
		...inspection,
		readiness: await getGraphProjectionReadState(
			input.db,
			input.organizationId,
		),
	};
}
