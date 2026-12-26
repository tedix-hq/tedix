import type { GraphProjectionRepairPhase } from "@tedix/db/schema/graph-projection";

export const GRAPH_PROJECTION_POST_REPAIR_DRAIN_EVENT_BUDGET = 31;
// Two equally expensive worst cases at eleven statements each. A clean batch:
// two lease-acquire statements, readiness and cursor reads, three batch reads
// (more only while another write is still open), the pre-write renewal, the
// checkpoint's renewal and cursor advance, and release. A
// last-event writer failure: the same reads and pre-write renewal, then two
// failure updates and release instead of the checkpoint.
export const GRAPH_PROJECTION_POST_REPAIR_DRAIN_FIXED_D1_QUERY_UPPER_BOUND = 11;
export const GRAPH_PROJECTION_POST_REPAIR_DRAIN_FIXED_D1_QUERY_HEADROOM = 11;
export const GRAPH_PROJECTION_POST_REPAIR_DRAIN_D1_QUERY_CEILING =
	GRAPH_PROJECTION_POST_REPAIR_DRAIN_EVENT_BUDGET +
	GRAPH_PROJECTION_POST_REPAIR_DRAIN_FIXED_D1_QUERY_HEADROOM;

export type GraphProjectionPostRepairDrainPlan = {
	maxBatches: 0 | 1;
	batchSize: number;
	d1QueryCeiling: number;
};

/**
 * A graph.sync invocation may finish a baseline page loop and still have
 * ordered outbox work after the captured high-water mark. Keep the inline
 * drain to one batch within the event budget. Remaining backlog stays durable
 * for the projection Workflow or the next sync request.
 */
export function planPostRepairGraphProjectionDrain(input: {
	repairComplete: boolean;
	requestedBatches: number;
	requestedBatchSize: number;
}): GraphProjectionPostRepairDrainPlan {
	const enabled = input.repairComplete && input.requestedBatches > 0;
	return {
		maxBatches: enabled ? 1 : 0,
		batchSize: enabled
			? Math.max(
					1,
					Math.min(
						GRAPH_PROJECTION_POST_REPAIR_DRAIN_EVENT_BUDGET,
						Math.trunc(input.requestedBatchSize),
					),
				)
			: 0,
		d1QueryCeiling: enabled
			? GRAPH_PROJECTION_POST_REPAIR_DRAIN_D1_QUERY_CEILING
			: 0,
	};
}

const GRAPH_PROJECTION_REPAIR_PHASE_ORDER = [
	"domains",
	"facts",
	"edges",
	"tedis",
	"decisions",
	"decision_predecessors",
	"knowledge_entries",
	"skills",
	"tedi_expertise",
	"capabilities",
	"capability_links",
	"entities",
	"entity_resolutions",
	"projects",
	"work_items",
	"work_item_sources",
	"sweep",
	"complete",
] as const satisfies readonly GraphProjectionRepairPhase[];

export function nextRepairPhase(
	phase: GraphProjectionRepairPhase,
): GraphProjectionRepairPhase {
	const index = GRAPH_PROJECTION_REPAIR_PHASE_ORDER.indexOf(phase);
	return GRAPH_PROJECTION_REPAIR_PHASE_ORDER[index + 1] ?? "complete";
}
