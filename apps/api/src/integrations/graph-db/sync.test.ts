import { describe, expect, it, vi } from "vite-plus/test";
import type { GraphWriter } from "./graph-writer";
import { processProjectionBatch } from "./projection-batch";
import type { GraphFact } from "./projection-records";
import { processSyncEvent } from "./sync";

// A case supplies only the writer methods it expects to reach; any other
// write throws instead of passing silently.
const writer = (methods: Partial<GraphWriter>) => methods as GraphWriter;

function fact(id: string): GraphFact {
	return {
		id,
		orgId: "org-1",
		tediId: null,
		domainId: null,
		content: id,
		summary: null,
		factType: "technical",
		confidence: 0.9,
		validTo: null,
		archivedAt: null,
		priority: "active",
		visibility: "org",
		accessCount: 0,
		usageCount: 0,
		createdAt: "2026-07-27T00:00:00.000Z",
		updatedAt: "2026-07-27T00:00:00.000Z",
	};
}

describe("graph sync batch", () => {
	it("rejects a payload whose tenant disagrees with its canonical envelope", async () => {
		const upsertFact = vi.fn<GraphWriter["upsertFact"]>();
		await expect(
			processSyncEvent(
				{
					op: "upsert_fact",
					id: "fact-1",
					orgId: "org-1",
					timestamp: 1,
					payload: { ...fact("fact-1"), orgId: "org-2" },
				},
				writer({ upsertFact }),
			),
		).rejects.toThrow(
			"payload organization does not match its canonical event envelope",
		);
		expect(upsertFact).not.toHaveBeenCalled();
	});

	it("enforces canonical tenant scope before bulk projection writes", async () => {
		const upsertFacts = vi.fn<NonNullable<GraphWriter["upsertFacts"]>>();
		await expect(
			processProjectionBatch(
				[
					{
						op: "upsert_fact",
						id: "fact-1",
						orgId: "org-1",
						timestamp: 1,
						payload: { ...fact("fact-1"), orgId: "org-2" },
					},
				],
				writer({ upsertFacts }),
			),
		).rejects.toThrow(
			"payload organization does not match its canonical event envelope",
		);
		expect(upsertFacts).not.toHaveBeenCalled();
	});

	it("defers decision predecessors and rejects a mismatched decision identity before writing", async () => {
		const upsertDecisionContexts =
			vi.fn<NonNullable<GraphWriter["upsertDecisionContexts"]>>();
		const upsertDecisions =
			vi.fn<NonNullable<GraphWriter["upsertDecisions"]>>();
		const decision = {
			id: "decision-1",
			orgId: "org-1",
			tediId: "tedi-1",
			action: "ship",
			rationale: "evidence",
			category: "test",
			confidence: 1,
			outcomeStatus: "success",
			evidence: "[]",
			objectiveId: null,
			approvalRequestId: null,
			createdAt: "2026-07-27T00:00:00.000Z",
			completedAt: null,
		} as const;
		const graphWriter = writer({
			upsertDecisionContexts,
			upsertDecisions,
		});

		await processProjectionBatch(
			[
				{
					op: "upsert_decision",
					id: decision.id,
					orgId: decision.orgId,
					timestamp: 1,
					payload: decision,
				},
			],
			graphWriter,
			{ deferDecisionPredecessors: true },
		);

		expect(upsertDecisionContexts).toHaveBeenCalledWith([decision], {
			requireProjectionEpoch: true,
			requireRepairEpoch: true,
		});
		expect(upsertDecisions).not.toHaveBeenCalled();

		await expect(
			processProjectionBatch(
				[
					{
						op: "upsert_decision",
						id: "decision-other",
						orgId: decision.orgId,
						timestamp: 2,
						payload: decision,
					},
				],
				graphWriter,
				{ deferDecisionPredecessors: true },
			),
		).rejects.toThrow(
			"payload identity does not match its canonical event envelope",
		);
		expect(upsertDecisionContexts).toHaveBeenCalledTimes(1);
	});

	it("rejects an edge identity that disagrees with its canonical envelope", async () => {
		const upsertEdge = vi.fn<GraphWriter["upsertEdge"]>();
		await expect(
			processSyncEvent(
				{
					op: "upsert_edge",
					id: "edge-1",
					orgId: "org-1",
					timestamp: 1,
					payload: {
						id: "edge-2",
						orgId: "org-1",
						sourceFactId: "source",
						targetFactId: "target",
						relationType: "related_to",
						strength: 0.8,
						context: null,
						updatedAt: null,
					},
				},
				writer({ upsertEdge }),
			),
		).rejects.toThrow(
			"payload identity does not match its canonical event envelope",
		);
		expect(upsertEdge).not.toHaveBeenCalled();
	});

	it("cannot let an old-tuple tombstone delete the final relationship upsert", async () => {
		const relationships = new Set<string>();
		const key = (target: string) => `source:${target}:related_to`;
		const oldEdge = {
			id: "edge-1:old",
			orgId: "org-1",
			sourceFactId: "source",
			targetFactId: "old-target",
			relationType: "related_to" as const,
			strength: 1,
			context: null,
			updatedAt: null,
		};
		const replacement = {
			...oldEdge,
			id: "edge-1",
			targetFactId: "new-target",
		};
		relationships.add(key("old-target"));

		await processProjectionBatch(
			[
				{
					op: "upsert_edge",
					id: replacement.id,
					orgId: "org-1",
					timestamp: 2,
					payload: replacement,
				},
				{
					op: "delete_edge",
					id: oldEdge.id,
					orgId: "org-1",
					timestamp: 1,
					payload: oldEdge,
				},
			],
			writer({
				deleteEdge: async (_source, target) => {
					relationships.delete(key(target));
				},
				upsertEdges: async (edges) => {
					for (const item of edges) {
						relationships.add(key(item.targetFactId));
					}
				},
			}),
		);

		expect([...relationships]).toEqual([key("new-target")]);
	});

	it("rejects a decision graph edge payload from another organization", async () => {
		const upsertDecisionGraphEdges =
			vi.fn<NonNullable<GraphWriter["upsertDecisionGraphEdges"]>>();
		await expect(
			processProjectionBatch(
				[
					{
						op: "upsert_decision_graph_edge",
						id: "e1",
						orgId: "org-2",
						timestamp: 0,
						payload: {
							id: "e1",
							orgId: "org-1",
							kind: "blocks",
							fromKind: "work_item",
							fromId: "e1-from",
							toKind: "work_item",
							toId: "e1-to",
							confidence: 1,
							note: null,
							occurredAt: "2026-10-21T08:00:00.000Z",
						},
					},
				],
				writer({ upsertDecisionGraphEdges }),
			),
		).rejects.toThrow("organization does not match");
		expect(upsertDecisionGraphEdges).not.toHaveBeenCalled();
	});
});
