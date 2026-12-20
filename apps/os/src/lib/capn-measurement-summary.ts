import type { LatencyStat, TransportLaneSummary } from "./capn-measurement";

type LatencyAccumulator = {
	count: number;
	totalMs: number;
	maxMs: number | null;
	lastMs: number | null;
};

type OffsetLedger = {
	seen: Set<number>;
	min: number;
	max: number;
	duplicates: number;
};

export type LaneState = {
	/** idempotencyKey → enqueue start (ms). */
	pendingEnqueues: Map<string, number>;
	firstTokenDone: Set<string>;
	visibleDone: Set<string>;
	disconnectedAt: number | null;
	seenEventIds: Set<string>;
	seenEventIdOrder: string[];
	ledgers: Map<string, OffsetLedger>;
	liveStubs: Map<number, string>;
	firstToken: LatencyAccumulator;
	sendToVisible: LatencyAccumulator;
	reconnectRecovery: LatencyAccumulator;
	duplicateEvents: number;
	replaySnapshots: number;
	replayEvents: number;
	streamStalls: number;
	connectFailures: number;
	unknownOutcomes: number;
	leakedStubs: number;
};

function createLatencyAccumulator(): LatencyAccumulator {
	return { count: 0, totalMs: 0, maxMs: null, lastMs: null };
}

export function createLaneState(): LaneState {
	return {
		pendingEnqueues: new Map(),
		firstTokenDone: new Set(),
		visibleDone: new Set(),
		disconnectedAt: null,
		seenEventIds: new Set(),
		seenEventIdOrder: [],
		ledgers: new Map(),
		liveStubs: new Map(),
		firstToken: createLatencyAccumulator(),
		sendToVisible: createLatencyAccumulator(),
		reconnectRecovery: createLatencyAccumulator(),
		duplicateEvents: 0,
		replaySnapshots: 0,
		replayEvents: 0,
		streamStalls: 0,
		connectFailures: 0,
		unknownOutcomes: 0,
		leakedStubs: 0,
	};
}

export function accumulate(
	accumulator: LatencyAccumulator,
	latencyMs: number,
): void {
	accumulator.count += 1;
	accumulator.totalMs += latencyMs;
	accumulator.maxMs =
		accumulator.maxMs === null
			? latencyMs
			: Math.max(accumulator.maxMs, latencyMs);
	accumulator.lastMs = latencyMs;
}

function latencyStat(accumulator: LatencyAccumulator): LatencyStat {
	return {
		count: accumulator.count,
		meanMs:
			accumulator.count === 0 ? null : accumulator.totalMs / accumulator.count,
		maxMs: accumulator.maxMs,
		lastMs: accumulator.lastMs,
	};
}

export function summarizeLane(state: LaneState): TransportLaneSummary {
	let wireDuplicates = 0;
	let wireMissingOffsets = 0;
	for (const ledger of state.ledgers.values()) {
		wireDuplicates += ledger.duplicates;
		const span = ledger.max - ledger.min + 1;
		wireMissingOffsets += Math.max(0, span - ledger.seen.size);
	}

	return {
		firstToken: latencyStat(state.firstToken),
		sendToVisible: latencyStat(state.sendToVisible),
		reconnectRecovery: latencyStat(state.reconnectRecovery),
		duplicateEvents: state.duplicateEvents,
		wireDuplicateOffsets: wireDuplicates,
		wireMissingOffsets,
		replaySnapshots: state.replaySnapshots,
		replayEvents: state.replayEvents,
		streamStalls: state.streamStalls,
		connectFailures: state.connectFailures,
		unknownOutcomes: state.unknownOutcomes,
		leakedStubs: state.leakedStubs,
		liveStubs: state.liveStubs.size,
	};
}
