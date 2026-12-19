import type { GraphProjectionOutboxEvent } from "@tedix/db/schema/graph-projection";
import type { GraphWriter } from "../integrations/graph-db/graph-writer";
import { describe, expect, it, vi } from "vite-plus/test";

const queryMocks = vi.hoisted(() => ({
	acquireGraphProjectionLease: vi.fn(),
	advanceGraphProjectionCursor: vi.fn(),
	getGraphProjectionCursor: vi.fn(),
	getGraphProjectionReadState: vi.fn(),
	readGraphProjectionBatch: vi.fn(),
	readGraphDomainBackfillPage: vi.fn(),
	readGraphEdgeBackfillPage: vi.fn(),
	readGraphFactBackfillPage: vi.fn(),
	recordGraphProjectionFailure: vi.fn(),
	releaseGraphProjectionLease: vi.fn(),
	renewGraphProjectionLease: vi.fn(),
}));

vi.mock("@tedix/db/queries/graph-projection/lease-cursor", async () => {
	const actual = await vi.importActual<
		typeof import("@tedix/db/queries/graph-projection/lease-cursor")
	>("@tedix/db/queries/graph-projection/lease-cursor");
	return {
		...actual,
		acquireGraphProjectionLease: queryMocks.acquireGraphProjectionLease,
		advanceGraphProjectionCursor: queryMocks.advanceGraphProjectionCursor,
		getGraphProjectionCursor: queryMocks.getGraphProjectionCursor,
		readGraphProjectionBatch: queryMocks.readGraphProjectionBatch,
		recordGraphProjectionFailure: queryMocks.recordGraphProjectionFailure,
		releaseGraphProjectionLease: queryMocks.releaseGraphProjectionLease,
		renewGraphProjectionLease: queryMocks.renewGraphProjectionLease,
	};
});

vi.mock("@tedix/db/queries/graph-projection/readiness", () => ({
	getGraphProjectionReadState: queryMocks.getGraphProjectionReadState,
}));
vi.mock("@tedix/db/queries/graph-projection/hydration", () => ({
	readGraphDomainBackfillPage: queryMocks.readGraphDomainBackfillPage,
	readGraphEdgeBackfillPage: queryMocks.readGraphEdgeBackfillPage,
	readGraphFactBackfillPage: queryMocks.readGraphFactBackfillPage,
}));

import { drainGraphProjectionOrganization } from "./graph-projection-drain";
import { repairGraphProjectionCore } from "./graph-projection-repair";

const PROJECTION_EPOCH = "generation-a";

function outbox(
	sequence: number,
	entityKind: GraphProjectionOutboxEvent["entityKind"],
	operation: GraphProjectionOutboxEvent["operation"],
	entityId = "shared-id",
): GraphProjectionOutboxEvent {
	return {
		sequence,
		eventId: `event-${sequence}`,
		organizationId: "org-1",
		entityKind,
		entityId,
		operation,
		payload: null,
		schemaVersion: 1,
		attemptCount: 0,
		nextAttemptAt: null,
		lastError: null,
		poisonedAt: null,
		createdAt: "2026-07-27T00:00:00.000Z",
	};
}

function writer(overrides: Partial<GraphWriter> = {}): GraphWriter {
	const noop = vi.fn(async () => undefined);
	return {
		upsertFact: noop,
		upsertEdge: noop,
		upsertDomain: noop,
		upsertTedi: noop,
		upsertDecision: noop,
		upsertKnowledgeEntry: noop,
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

function arrange(events: GraphProjectionOutboxEvent[]): void {
	vi.clearAllMocks();
	queryMocks.acquireGraphProjectionLease.mockResolvedValue(true);
	queryMocks.getGraphProjectionReadState.mockResolvedValue({
		projectionEpoch: PROJECTION_EPOCH,
	});
	queryMocks.getGraphProjectionCursor.mockResolvedValue(0);
	queryMocks.readGraphProjectionBatch.mockResolvedValue(events);
	queryMocks.advanceGraphProjectionCursor.mockResolvedValue(true);
	queryMocks.recordGraphProjectionFailure.mockResolvedValue({
		attemptCount: 1,
		poisoned: false,
		nextAttemptAt: "2026-07-27T00:00:02.000Z",
	});
	queryMocks.releaseGraphProjectionLease.mockResolvedValue(undefined);
	queryMocks.renewGraphProjectionLease.mockResolvedValue(true);
}

describe("durable graph projection drain", () => {
	it("does not hydrate or acknowledge after a newer repair rotates the epoch", async () => {
		const pending = outbox(6, "fact", "delete", "fact-1");
		arrange([pending]);
		queryMocks.getGraphProjectionReadState.mockResolvedValueOnce({
			projectionEpoch: "generation-b",
		});
		const deleteFact = vi.fn(async () => undefined);

		const result = await drainGraphProjectionOrganization({
			db: {} as never,
			writer: writer({ deleteFact }),
			organizationId: "org-1",
			projectionEpoch: PROJECTION_EPOCH,
		});

		expect(result).toMatchObject({
			acquired: true,
			processed: 0,
			blocked: "epoch_changed",
			failedSequence: null,
		});
		expect(queryMocks.getGraphProjectionCursor).not.toHaveBeenCalled();
		expect(queryMocks.readGraphProjectionBatch).not.toHaveBeenCalled();
		expect(deleteFact).not.toHaveBeenCalled();
		expect(queryMocks.recordGraphProjectionFailure).not.toHaveBeenCalled();
		expect(queryMocks.advanceGraphProjectionCursor).not.toHaveBeenCalled();
		expect(queryMocks.releaseGraphProjectionLease).toHaveBeenCalledTimes(1);
	});

	it("retains every coalesced source event when the shared phased writer fails", async () => {
		const factDelete = outbox(11, "fact", "delete");
		const domainDelete = outbox(12, "domain", "delete");
		arrange([factDelete, domainDelete]);
		const projectionError = new Error("domain write failed");
		const deleteFact = vi.fn(async () => undefined);
		const deleteDomain = vi.fn(async () => {
			throw projectionError;
		});

		const result = await drainGraphProjectionOrganization({
			db: {} as never,
			writer: writer({ deleteFact, deleteDomain }),
			organizationId: "org-1",
			projectionEpoch: PROJECTION_EPOCH,
		});

		expect(deleteFact).toHaveBeenCalledWith("shared-id", "org-1");
		expect(deleteDomain).toHaveBeenCalledWith("shared-id", "org-1");
		expect(result).toMatchObject({
			blocked: "projection_error",
			failedSequence: 11,
			processed: 0,
			cursorAfter: 0,
		});
		expect(queryMocks.recordGraphProjectionFailure).toHaveBeenCalledWith(
			expect.anything(),
			factDelete,
			projectionError,
		);
		expect(queryMocks.recordGraphProjectionFailure).toHaveBeenCalledWith(
			expect.anything(),
			domainDelete,
			projectionError,
		);
		expect(queryMocks.advanceGraphProjectionCursor).not.toHaveBeenCalled();
	});

	it("revokes a resolution with its canonical validity cutoff", async () => {
		const validTo = "2026-07-26T23:59:59.000Z";
		const resolutionDelete = {
			...outbox(31, "entity_resolution", "delete", "resolution-1"),
			payload: {
				mentionId: "mention-1",
				factId: "fact-1",
				entityId: null,
				decisionId: "rollback-1",
				validTo,
			},
		} satisfies GraphProjectionOutboxEvent;
		arrange([resolutionDelete]);
		const revokeEntityResolution = vi.fn(async () => undefined);

		const result = await drainGraphProjectionOrganization({
			db: {} as never,
			writer: writer({ revokeEntityResolution }),
			organizationId: "org-1",
			projectionEpoch: PROJECTION_EPOCH,
		});

		expect(revokeEntityResolution).toHaveBeenCalledWith(
			"resolution-1",
			"org-1",
			validTo,
		);
		expect(revokeEntityResolution).toHaveBeenCalledTimes(1);
		expect(result).toMatchObject({
			blocked: null,
			processed: 1,
			cursorAfter: 31,
		});
	});
});

describe("full-manifest graph projection repair", () => {
	it("does not mutate or checkpoint a page after its lease assertion fails", async () => {
		queryMocks.readGraphFactBackfillPage.mockResolvedValueOnce({
			rows: [
				{
					id: "fact-1",
					organizationId: "org-1",
					tediId: null,
					domainId: null,
					content: "Canonical evidence",
					summary: null,
					factType: "technical",
					confidence: 0.9,
					validTo: null,
					archivedAt: null,
					priority: null,
					visibility: null,
					accessCount: 0,
					usageCount: 0,
					createdAt: "2026-07-27T00:00:00.000Z",
					updatedAt: "2026-07-27T00:00:00.000Z",
				},
			],
			nextCursor: "fact-1",
			done: false,
		});
		const upsertFacts = vi.fn(async () => undefined);
		const onCheckpoint = vi.fn(async () => undefined);

		await expect(
			repairGraphProjectionCore({
				db: {} as never,
				writer: writer({ upsertFacts }),
				organizationId: "org-1",
				projectionEpoch: "generation-a",
				repairEpoch: "repair-7",
				checkpoint: { phase: "facts", cursor: null },
				maxPages: 1,
				beforePage: async () => {
					throw new Error("repair lease lost");
				},
				onCheckpoint,
				sweepRepair: vi.fn(async () => undefined),
			}),
		).rejects.toThrow("repair lease lost");

		expect(upsertFacts).not.toHaveBeenCalled();
		expect(onCheckpoint).not.toHaveBeenCalled();
	});
});
