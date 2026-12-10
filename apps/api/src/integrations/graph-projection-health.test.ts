import { describe, expect, it, vi } from "vite-plus/test";

const graphMocks = vi.hoisted(() => ({
	runCypherWithParams: vi.fn(),
}));

vi.mock("./graph-db/client", () => ({
	runCypherWithParams: graphMocks.runCypherWithParams,
}));

import {
	assessGraphProjectionCoverage,
	assessGraphProjectionEdgeParity,
} from "./graph-projection-health";

const checkedAt = "2026-07-18T12:00:00.000Z";

describe("assessGraphProjectionCoverage", () => {
	it("fails overdue missing and stale facts", () => {
		const result = assessGraphProjectionCoverage({
			canonicalFacts: [
				{ id: "missing", canonicalUpdatedAt: "2026-07-18T11:00:00.000Z" },
				{ id: "stale", canonicalUpdatedAt: "2026-07-18T11:30:00.000Z" },
			],
			projectedFacts: [
				{
					factId: "missing",
					projectedFactId: null,
					projectedUpdatedAt: null,
				},
				{
					factId: "stale",
					projectedFactId: "stale",
					projectedUpdatedAt: "2026-07-18T11:00:00.000Z",
				},
			],
			configured: true,
			transportHealthy: true,
			checkedAt,
			sampleLimit: 25,
		});

		expect(result).toMatchObject({
			gateStatus: "failing",
			passesGate: false,
			projectedCount: 1,
			missingCount: 1,
			staleCount: 1,
			overdueCount: 2,
			sampleCoverageRatio: 0.5,
			maxObservedLagMs: 30 * 60 * 1000,
		});
		expect(result.facts.map((fact) => fact.status)).toEqual([
			"missing_overdue",
			"stale_overdue",
		]);
	});

	it("never passes when Neo4j transport is unavailable or D1 has no sample", () => {
		const unavailable = assessGraphProjectionCoverage({
			canonicalFacts: [
				{ id: "fact-1", canonicalUpdatedAt: "2026-07-18T11:00:00.000Z" },
			],
			projectedFacts: [],
			configured: true,
			transportHealthy: false,
			checkedAt,
			sampleLimit: 25,
		});
		const empty = assessGraphProjectionCoverage({
			canonicalFacts: [],
			projectedFacts: [],
			configured: true,
			transportHealthy: true,
			checkedAt,
			sampleLimit: 25,
		});

		expect(unavailable.gateStatus).toBe("unavailable");
		expect(unavailable.passesGate).toBe(false);
		expect(empty.gateStatus).toBe("insufficient_data");
		expect(empty.passesGate).toBe(false);
	});
});

describe("assessGraphProjectionEdgeParity", () => {
	it("fails closed for missing or mismatched D1 edges", () => {
		const result = assessGraphProjectionEdgeParity({
			canonicalEdges: [
				{
					id: "edge-current",
					sourceFactId: "a",
					targetFactId: "b",
					relationType: "requires",
					canonicalCreatedAt: checkedAt,
				},
				{
					id: "edge-mismatch",
					sourceFactId: "b",
					targetFactId: "c",
					relationType: "related_to",
					canonicalCreatedAt: checkedAt,
				},
				{
					id: "edge-missing",
					sourceFactId: "c",
					targetFactId: "d",
					relationType: "caused_by",
					canonicalCreatedAt: checkedAt,
				},
			],
			projectedEdges: [
				{
					edgeId: "edge-current",
					projectedEdgeId: "edge-current",
					projectedSourceFactId: "a",
					projectedTargetFactId: "b",
					projectedRelationType: "requires",
				},
				{
					edgeId: "edge-mismatch",
					projectedEdgeId: "edge-mismatch",
					projectedSourceFactId: "b",
					projectedTargetFactId: "c",
					projectedRelationType: "contradicts",
				},
			],
			transportHealthy: true,
		});

		expect(result).toMatchObject({
			passesGate: false,
			sampleSize: 3,
			projectedCount: 2,
			missingCount: 1,
			mismatchCount: 1,
		});
		expect(result.edges.map((edge) => edge.status)).toEqual([
			"current",
			"mismatched",
			"missing",
		]);
	});
});
