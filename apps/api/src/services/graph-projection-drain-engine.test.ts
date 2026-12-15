import type { GraphProjectionOutboxEvent } from "@tedix/db/schema/graph-projection";
import type { SyncEvent } from "../integrations/graph-db/types";
import { describe, expect, it, vi } from "vite-plus/test";

const queryMocks = vi.hoisted(() => ({
	advanceGraphProjectionCursor: vi.fn(),
	getGraphProjectionCursor: vi.fn(),
	readGraphProjectionBatch: vi.fn(),
	recordGraphProjectionFailure: vi.fn(),
	renewGraphProjectionLease: vi.fn(),
}));

vi.mock("@tedix/db/queries/graph-projection/lease-cursor", async () => {
	const actual = await vi.importActual<
		typeof import("@tedix/db/queries/graph-projection/lease-cursor")
	>("@tedix/db/queries/graph-projection/lease-cursor");
	return { ...actual, ...queryMocks };
});

import { runGraphProjectionDrain } from "./graph-projection-drain-engine";

const DB = {} as never;

function outbox(sequence: number): GraphProjectionOutboxEvent {
	return {
		sequence,
		eventId: `event-${sequence}`,
		organizationId: "org-1",
		entityKind: "fact",
		entityId: `fact-${sequence}`,
		operation: "upsert",
		payload: null,
		schemaVersion: 1,
		attemptCount: 0,
		nextAttemptAt: null,
		lastError: null,
		poisonedAt: null,
		createdAt: "2026-07-27T00:00:00.000Z",
	};
}

function syncEvent(sequence: number): SyncEvent {
	return {
		op: "upsert_fact",
		id: `fact-${sequence}`,
		orgId: "org-1",
		timestamp: 0,
		payload: { id: `fact-${sequence}`, orgId: "org-1" } as never,
	};
}

/** Batches served in order, then an empty read. */
function serveBatches(batches: GraphProjectionOutboxEvent[][]): void {
	vi.clearAllMocks();
	queryMocks.getGraphProjectionCursor.mockResolvedValue(0);
	queryMocks.renewGraphProjectionLease.mockResolvedValue(true);
	queryMocks.advanceGraphProjectionCursor.mockResolvedValue(true);
	queryMocks.recordGraphProjectionFailure.mockResolvedValue(undefined);
	const queue = [...batches];
	queryMocks.readGraphProjectionBatch.mockImplementation(async () =>
		queue.length > 0 ? queue.shift()! : [],
	);
}

function engineInput(overrides: Record<string, unknown> = {}) {
	return {
		db: DB,
		organizationId: "org-1",
		leaseToken: "token-a",
		maxBatches: 5,
		hydrate: async (events: GraphProjectionOutboxEvent[]) =>
			events.map((event) => syncEvent(event.sequence)),
		project: async () => undefined,
		...overrides,
	};
}

describe("graph projection drain engine", () => {
	it("never advances past an event the phased write did not commit", async () => {
		const events = [outbox(1), outbox(2)];
		serveBatches([events]);
		const writeError = new Error("Neo4j transaction failed");

		const run = await runGraphProjectionDrain(
			engineInput({
				project: async () => {
					throw writeError;
				},
			}),
		);

		expect(run.stop).toMatchObject({
			kind: "projection_failed",
			failedSequence: 1,
		});
		expect(run.cursor).toBe(0);
		expect(queryMocks.advanceGraphProjectionCursor).not.toHaveBeenCalled();
		// The whole coalesced batch is retained: the Neo4j API reports no
		// per-row failure, so guessing which row failed would drop the others.
		expect(queryMocks.recordGraphProjectionFailure).toHaveBeenCalledTimes(2);
	});

	it("does not write or advance when the lease is no longer ours", async () => {
		serveBatches([[outbox(1)]]);
		queryMocks.renewGraphProjectionLease.mockResolvedValue(false);
		const project = vi.fn(async () => undefined);

		const run = await runGraphProjectionDrain(engineInput({ project }));

		expect(run.stop).toEqual({ kind: "lease_lost", phase: "project" });
		expect(project).not.toHaveBeenCalled();
		expect(queryMocks.advanceGraphProjectionCursor).not.toHaveBeenCalled();
		// A coordination failure must never consume an event's poison budget.
		expect(queryMocks.recordGraphProjectionFailure).not.toHaveBeenCalled();
	});
});
