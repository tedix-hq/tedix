import type {
	CapnConversationSnapshot,
	CapnConversationStub,
	CapnEventFrame,
	CapnStreamCursor,
} from "@/capnweb/contract";

// A server pump can die behind a healthy WebSocket, so socket-break callbacks
// alone cannot tell the machine that a quiet tail has stopped delivering.
const CAPN_LIVENESS_IDLE_MS = 45_000;

function isStreamStale(
	cursor: CapnStreamCursor | null,
	probe: CapnConversationSnapshot,
): boolean {
	if (probe.runId === null) return false;
	if (cursor === null || probe.runId !== cursor.runId) {
		// A new run with no events is a legitimate quiet tail.
		return probe.events.length > 0;
	}
	return (probe.cursor?.offset ?? 0) > cursor.offset;
}

export function createCapnLivenessWatch(options: {
	setTimer: (callback: () => void, ms: number) => unknown;
	clearTimer: (handle: unknown) => void;
	now: () => number;
	isCurrent: (epoch: number) => boolean;
	getConversation: () => CapnConversationStub | null;
	getCursor: () => CapnStreamCursor | null;
	deliver: (frame: CapnEventFrame) => void;
	recordSnapshot: (snapshot: CapnConversationSnapshot) => void;
	onBroken: (epoch: number) => void;
	onStall: () => void;
}) {
	const { setTimer, clearTimer, now } = options;
	let timer: unknown = null;
	let lastLivenessAt = 0;

	const noteActivity = () => {
		lastLivenessAt = now();
	};

	const stop = () => {
		if (timer === null) return;
		clearTimer(timer);
		timer = null;
	};

	// Recheck elapsed silence when the timer fires instead of resetting it
	// on each frame. Streaming bursts only update the timestamp.
	const arm = (epoch: number) => {
		stop();
		if (!options.isCurrent(epoch)) return;
		const elapsed = now() - lastLivenessAt;
		const wait = Math.max(CAPN_LIVENESS_IDLE_MS - elapsed, 0);
		timer = setTimer(() => {
			timer = null;
			if (!options.isCurrent(epoch)) return;
			if (now() - lastLivenessAt < CAPN_LIVENESS_IDLE_MS) {
				arm(epoch);
				return;
			}
			void probeLiveness(epoch);
		}, wait);
	};

	const probeLiveness = async (epoch: number): Promise<void> => {
		const target = options.getConversation();
		if (!options.isCurrent(epoch) || target === null) return;
		const anchor = options.getCursor();
		const takeProbe = async (
			cursor: CapnStreamCursor | null,
		): Promise<CapnConversationSnapshot | null> => {
			let probe: CapnConversationSnapshot;
			try {
				probe = await target.snapshot(cursor);
			} catch {
				// An unreachable capability needs the socket-break backoff path.
				if (options.isCurrent(epoch)) options.onBroken(epoch);
				return null;
			}
			if (!options.isCurrent(epoch)) return null;
			options.recordSnapshot(probe);
			return probe;
		};

		// A snapshot reports the end of one page, not the end of the run.
		// Only probing from our cursor can prove we drained a long run.
		const probe = await takeProbe(anchor);
		if (probe === null) return;
		let stale = isStreamStale(anchor, probe);
		for (const frame of probe.events) options.deliver(frame);
		// An anchored probe cannot see newer runs. The pump can move on once
		// its run closes, and a missing receipt cannot prove it is still open.
		if (
			!stale &&
			anchor !== null &&
			(probe.stream === null || probe.stream.closed)
		) {
			const rollover = await takeProbe(null);
			if (rollover === null) return;
			stale = isStreamStale(anchor, rollover);
			for (const frame of rollover.events) options.deliver(frame);
		}
		noteActivity();
		if (!stale) {
			arm(epoch);
			return;
		}
		// The server answered and proved a gap: reconnect without backoff.
		options.onStall();
	};

	return { arm, stop, noteActivity };
}
