import { describe, expect, it, vi } from "vite-plus/test";
import type { GraphWriter } from "./graph-writer";
import { processProjectionBatch } from "./projection-batch";
import { processSyncEvent } from "./sync";
import type { GraphDecisionEdge, GraphFact, SyncEvent } from "./types";

function writer(overrides: Partial<GraphWriter> = {}): GraphWriter {
	const noop = vi.fn(async () => undefined);
	return {
		upsertFact: noop,
		upsertEdge: noop,
		upsertDomain: noop,
		upsertTedi: noop,
		upsertDecision: noop,
		upsertKnowledgeEntry: noop,
		upsertProject: noop,
		upsertWorkItem: noop,
		upsertWorkItemSource: noop,
		deleteProject: noop,
		deleteWorkItem: noop,
		deleteWorkItemSource: noop,
		upsertSkill: noop,
		upsertCapability: noop,
		upsertCapabilityLink: noop,
		upsertEntity: noop,
		upsertEntityResolution: noop,
		deleteCapability: noop,
		deleteCapabilityLink: noop,
		deleteFact: noop,
		deleteEdge: noop,
		deleteDomain: noop,
		deleteTedi: noop,
		deleteDecision: noop,
		deleteKnowledgeEntry: noop,
		deleteSkill: noop,
		deleteEntity: noop,
		revokeEntityResolution: noop,
		upsertTediExpertise: noop,
		deleteTediExpertise: noop,
		...overrides,
	};
}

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

	it("validates canonical decision scope before a deferred predecessor batch", async () => {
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
						id: decision.id,
						orgId: "org-2",
						timestamp: 2,
						payload: decision,
					},
				],
				graphWriter,
				{ deferDecisionPredecessors: true },
			),
		).rejects.toThrow(
			"payload organization does not match its canonical event envelope",
		);

		await expect(
			processProjectionBatch(
				[
					{
						op: "upsert_decision",
						id: "decision-other",
						orgId: decision.orgId,
						timestamp: 3,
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
});

const edge = (id: string, kind: GraphDecisionEdge["kind"]) =>
	({
		id,
		orgId: "org-1",
		kind,
		fromKind: "work_item",
		fromId: `${id}-from`,
		toKind: "work_item",
		toId: `${id}-to`,
		confidence: 1,
		note: null,
		occurredAt: "2026-10-21T08:00:00.000Z",
	}) satisfies GraphDecisionEdge;

const event = (
	op: "upsert_decision_graph_edge" | "delete_decision_graph_edge",
	payload: GraphDecisionEdge,
): SyncEvent => ({
	op,
	id: payload.id,
	orgId: payload.orgId,
	timestamp: 0,
	payload,
});

describe("decision graph projection batches", () => {
	it("rejects an edge payload from another organization", async () => {
		const writer = {
			upsertDecisionGraphEdges: vi.fn(),
		} as unknown as GraphWriter;
		await expect(
			processProjectionBatch(
				[
					{
						...event("upsert_decision_graph_edge", edge("e1", "blocks")),
						orgId: "org-2",
					},
				],
				writer,
			),
		).rejects.toThrow("organization does not match");
	});
});
