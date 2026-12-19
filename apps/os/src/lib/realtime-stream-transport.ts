import type { CapnConnectFn } from "@/capnweb/contract";
import { createCapnChatMachine } from "@/lib/capn-chat-machine";
import type { TransportMetrics } from "@/lib/capn-measurement";
import type { CapnSessionLeaseHandle } from "@/lib/capn-session-hub";
import type {
	ConversationStreamFrame,
	ConversationStreamStatus,
} from "@/lib/conversation-stream";
import {
	createProjectionEnvelope,
	type ProjectionEnvelope,
} from "@/lib/projection-envelope";
import type { RealtimeStreamConfig } from "@/lib/realtime-stream-types";

export type RealtimeSubscriber = {
	/** The original frame and its shared local delivery metadata. */
	onFrame?: (
		frame: ConversationStreamFrame,
		envelope: ProjectionEnvelope,
	) => void;
	onStatus?: (status: ConversationStreamStatus) => void;
};

// A single failed connection can be transient. A proven stall means durable
// events were missed, so degrade immediately and keep retrying in either case.
const REALTIME_DEGRADED_AFTER_FAILURES = 2;
const REALTIME_DEGRADED_AFTER_STALLS = 1;

export function createRealtimeStreamTransport(options: {
	conversationId: string;
	key: string;
	config: RealtimeStreamConfig;
	connect: CapnConnectFn;
	lease: CapnSessionLeaseHandle;
	metrics: TransportMetrics | null;
	publishStatus: () => void;
}) {
	const {
		conversationId,
		key,
		config,
		connect,
		lease,
		metrics,
		publishStatus,
	} = options;
	const subscribers = new Map<number, RealtimeSubscriber>();
	let status: ConversationStreamStatus = "connecting";
	let generation = 1;
	let connectFailures = 0;
	let stalls = 0;
	let degraded = false;
	// A socket reconnect alone does not prove that push delivery resumed.
	let stalledUntilFrame = false;

	const machine = createCapnChatMachine({
		conversationId,
		connect,
		lease,
		onFrame(frame) {
			if (stalledUntilFrame) {
				stalledUntilFrame = false;
				degraded = false;
				publishStatus();
			}
			// Share one generation stamp; a callback can release its own lease.
			const envelope = createProjectionEnvelope({
				generation,
				replay: false,
				frame,
			});
			for (const subscriber of Array.from(subscribers.values())) {
				subscriber.onFrame?.(frame, envelope);
			}
		},
		onStatus(nextStatus) {
			// Reconnect replay is authoritative over callbacks from the dead stream.
			if (nextStatus === "reconnecting" && status !== "reconnecting") {
				generation += 1;
			}
			if (nextStatus === "open") {
				connectFailures = 0;
				if (!stalledUntilFrame) degraded = false;
			}
			status = nextStatus;
			for (const subscriber of Array.from(subscribers.values())) {
				subscriber.onStatus?.(nextStatus);
			}
			publishStatus();
		},
		// Run-namespaced ledger key: offsets are run-local.
		recordWireOffset: metrics
			? (streamKey, offset) =>
					metrics.recordWireOffset("capn", streamKey, offset)
			: undefined,
		recordConnectFailure() {
			metrics?.recordConnectFailure("capn");
			connectFailures += 1;
			if (!degraded && connectFailures >= REALTIME_DEGRADED_AFTER_FAILURES) {
				degraded = true;
				publishStatus();
			}
		},
		recordSnapshotReplay: metrics
			? (streamKey, eventCount) =>
					metrics.recordSnapshotReplay("capn", streamKey, eventCount)
			: undefined,
		recordStreamStall() {
			metrics?.recordStreamStall("capn", key);
			stalls += 1;
			if (!degraded && stalls >= REALTIME_DEGRADED_AFTER_STALLS) {
				degraded = true;
			}
			stalledUntilFrame = true;
			publishStatus();
		},
		trackStub: metrics
			? (label) => metrics.trackStub("capn", label)
			: undefined,
		setTimeoutFn: config.setTimeoutFn,
		clearTimeoutFn: config.clearTimeoutFn,
		setLivenessTimerFn: config.setLivenessTimerFn,
		clearLivenessTimerFn: config.clearLivenessTimerFn,
		nowFn: config.nowFn,
		randomFn: config.randomFn,
	});

	return {
		subscribers,
		actions: machine.actions,
		get status() {
			return status;
		},
		get generation() {
			return generation;
		},
		get degraded() {
			return degraded;
		},
		replayTo(subscriber: RealtimeSubscriber) {
			// Late joiners reuse the local frame buffer without another wire backfill.
			for (const frame of machine.getFrames()) {
				subscriber.onFrame?.(
					frame,
					createProjectionEnvelope({ generation, replay: true, frame }),
				);
			}
			subscriber.onStatus?.(status);
		},
		close() {
			generation += 1;
			subscribers.clear();
			machine.close();
			metrics?.markSessionClosed("capn");
		},
	};
}
