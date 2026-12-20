import { describe, expect, it } from "vite-plus/test";
import {
	GRAPH_PROJECTION_POST_REPAIR_DRAIN_D1_QUERY_CEILING,
	GRAPH_PROJECTION_POST_REPAIR_DRAIN_EVENT_BUDGET,
	nextRepairPhase,
	planPostRepairGraphProjectionDrain,
} from "./graph-repair-events";

describe("graph repair planning", () => {
	it("defers the inline drain until repair completes", () => {
		expect(
			planPostRepairGraphProjectionDrain({
				repairComplete: false,
				requestedBatches: 2,
				requestedBatchSize: 100,
			}),
		).toEqual({ maxBatches: 0, batchSize: 0, d1QueryCeiling: 0 });
	});

	it("caps the post-repair drain at one batch within the event and query budgets", () => {
		expect(
			planPostRepairGraphProjectionDrain({
				repairComplete: true,
				requestedBatches: 2,
				requestedBatchSize: 100,
			}),
		).toEqual({
			maxBatches: 1,
			batchSize: GRAPH_PROJECTION_POST_REPAIR_DRAIN_EVENT_BUDGET,
			d1QueryCeiling: GRAPH_PROJECTION_POST_REPAIR_DRAIN_D1_QUERY_CEILING,
		});
	});

	it("repairs decisions before their predecessor links", () => {
		expect(nextRepairPhase("decisions")).toBe("decision_predecessors");
		expect(nextRepairPhase("decision_predecessors")).toBe("knowledge_entries");
	});
});
