import {
	type CapnConnectFn,
	type CapnConversationSnapshot,
	type CapnConversationStub,
	type CapnEventFrame,
	type CapnSessionStub,
	capnStreamKey,
	type CapnStreamCursor,
	type CapnStubLike,
} from "@/capnweb/contract";
import {
	type CapnChatActions,
	createCapnChatActions,
} from "@/lib/capn-chat-actions";
import { createCapnLivenessWatch } from "@/lib/capn-chat-liveness";
import { createCapnChatState } from "@/lib/capn-chat-state";
import type { CapnSessionLeaseHandle } from "@/lib/capn-session-hub";
import {
	type ConversationResumeWatermarks,
	type ConversationStreamFrame,
	type ConversationStreamStatus,
	nextBackoffDelayMs,
} from "@/lib/conversation-stream";

const CAPN_HANDSHAKE_TIMEOUT_MS = 15_000;

export type CapnChatMachineOptions = {
	conversationId: string;
	/** Dials a session directly when no shared lease is supplied. */
	connect: CapnConnectFn;
	/**
	 * A shared-session lease. The hub owns the root and reports socket death;
	 * this machine still owns retries, cursors, and capability re-acquisition.
	 */
	lease?: CapnSessionLeaseHandle;
	/**
	 * Carries the cursor across machine recreation after a clean session.
	 * Defaults to the tab-wide store. Pass `null` to force a cold open.
	 */
	resumeWatermarks?: ConversationResumeWatermarks | null;
	/** Called once per unseen frame ID, in arrival order (schema-valid only). */
	onFrame: (frame: ConversationStreamFrame) => void;
	onStatus?: (status: ConversationStreamStatus) => void;
	/** Dev measurement taps (absent in production). */
	recordWireOffset?: (streamKey: string, offset: number) => void;
	recordConnectFailure?: () => void;
	/** A resume cursor was abandoned as unresolvable; the lane replays the current run. */
	recordCursorReset?: () => void;
	/** One replay snapshot was served: reconnect resume or liveness probe. */
	recordSnapshotReplay?: (streamKey: string, eventCount: number) => void;
	/** The watchdog forced a reconnect, signaling degraded push delivery. */
	recordStreamStall?: () => void;
	trackStub?: (label: string) => () => void;
	/** Injectable timers so backoff is unit-testable without a DOM clock. */
	setTimeoutFn?: (callback: () => void, ms: number) => unknown;
	clearTimeoutFn?: (handle: unknown) => void;
	/** The watchdog uses a separate timer queue from reconnect backoff. */
	setLivenessTimerFn?: (callback: () => void, ms: number) => unknown;
	clearLivenessTimerFn?: (handle: unknown) => void;
	/** Separate from backoff and the established-stream watchdog. */
	setHandshakeTimerFn?: (callback: () => void, ms: number) => unknown;
	clearHandshakeTimerFn?: (handle: unknown) => void;
	/** Injectable clock for the watchdog's silence window. */
	nowFn?: () => number;
	/** Injectable randomness for backoff jitter. */
	randomFn?: () => number;
};

export type CapnChatMachineHandle = {
	close(): void;
	actions: CapnChatActions;
	getFrames(): ConversationStreamFrame[];
	/** The latest server-issued position; null before a position is known. */
	getCursor(): CapnStreamCursor | null;
};

function isStubLike(stub: unknown): boolean {
	// Real stubs and RpcPromises are proxies with function targets.
	return (
		stub !== null && (typeof stub === "object" || typeof stub === "function")
	);
}

function disposeQuietly(stub: unknown): void {
	if (!isStubLike(stub)) return;
	try {
		(stub as CapnStubLike)[Symbol.dispose]?.();
	} catch {
		// Disposal must never throw into the app.
	}
}

const setTimer = (callback: () => void, ms: number) => setTimeout(callback, ms);
const clearTimer = (handle: unknown) =>
	clearTimeout(handle as ReturnType<typeof setTimeout>);

/** Owns the Cap'n Web connection lifecycle without depending on React. */
export function createCapnChatMachine(
	options: CapnChatMachineOptions,
): CapnChatMachineHandle {
	const setTimeoutFn = options.setTimeoutFn ?? setTimer;
	const clearTimeoutFn = options.clearTimeoutFn ?? clearTimer;
	const setLivenessTimerFn = options.setLivenessTimerFn ?? setTimer;
	const clearLivenessTimerFn = options.clearLivenessTimerFn ?? clearTimer;
	const setHandshakeTimerFn = options.setHandshakeTimerFn ?? setTimer;
	const clearHandshakeTimerFn = options.clearHandshakeTimerFn ?? clearTimer;
	const nowFn = options.nowFn ?? (() => Date.now());
	const randomFn = options.randomFn ?? Math.random;

	const state = createCapnChatState(options);
	let closed = false;
	let attempt = 0;
	/** Bumped on every connection death/teardown; stale async work no-ops. */
	let epoch = 0;
	let conversation: CapnConversationStub | null = null;
	/** Reverse-order disposal ledger: adopted root → conversation → subscription. */
	let disposers: Array<() => void> = [];
	let timer: unknown = null;
	let cancelHandshake: (() => void) | null = null;

	const isCurrent = (connectionEpoch: number) =>
		!closed && connectionEpoch === epoch;
	const deliver = (frame: CapnEventFrame): void => {
		if (!closed) state.deliver(frame, liveness.noteActivity);
	};
	const recordSnapshot = (snapshot: CapnConversationSnapshot) => {
		options.recordSnapshotReplay?.(
			snapshot.runId === null
				? options.conversationId
				: capnStreamKey(options.conversationId, snapshot.runId),
			snapshot.events.length,
		);
	};

	const adoptStub = (stub: CapnStubLike | null | undefined, label: string) => {
		if (stub === undefined || !isStubLike(stub)) return;
		const release = options.trackStub?.(label);
		disposers.push(() => {
			try {
				disposeQuietly(stub);
			} finally {
				release?.();
			}
		});
	};

	const disposeStubs = () => {
		conversation = null;
		const pending = disposers;
		disposers = [];
		// Deterministic order: subscription, then conversation, then root.
		for (let index = pending.length - 1; index >= 0; index -= 1) {
			pending[index]?.();
		}
	};

	const scheduleReconnect = () => {
		if (closed) return;
		state.setStatus("reconnecting");
		// Jitter prevents tabs that lost the same socket from redialing in sync.
		const delay = nextBackoffDelayMs(attempt, randomFn);
		attempt += 1;
		timer = setTimeoutFn(() => void establish(), delay);
	};

	const liveness = createCapnLivenessWatch({
		setTimer: setLivenessTimerFn,
		clearTimer: clearLivenessTimerFn,
		now: nowFn,
		isCurrent,
		getConversation: () => conversation,
		getCursor: state.getCursor,
		deliver,
		recordSnapshot,
		onBroken,
		onStall() {
			options.recordStreamStall?.();
			epoch += 1;
			disposeStubs();
			state.setStatus("reconnecting");
			void establish();
		},
	});

	function onBroken(brokenEpoch: number) {
		if (!isCurrent(brokenEpoch)) return;
		cancelHandshake?.();
		epoch += 1;
		liveness.stop();
		disposeStubs();
		scheduleReconnect();
	}

	async function establish(): Promise<void> {
		if (closed) return;
		const myEpoch = epoch;
		let rejectHandshake!: (error: Error) => void;
		const deadline = new Promise<never>((_, reject) => {
			rejectHandshake = reject;
		});
		const handshakeTimer = setHandshakeTimerFn(
			() => rejectHandshake(new Error("Cap'n Web handshake timed out")),
			CAPN_HANDSHAKE_TIMEOUT_MS,
		);
		const cancel = () => {
			clearHandshakeTimerFn(handshakeTimer);
			rejectHandshake(new Error("Cap'n Web handshake was closed"));
		};
		cancelHandshake = cancel;
		const awaitStage = <T>(request: PromiseLike<T>, disposeLate = false) => {
			let pending = true;
			// RpcPromises are disposable: abandon the remote call on teardown,
			// while still observing late plain-Promise completions below.
			disposers.push(() => {
				if (pending) disposeQuietly(request);
			});
			const result = Promise.resolve(request).then(
				(value) => {
					pending = false;
					if (disposeLate && !isCurrent(myEpoch)) disposeQuietly(value);
					return value;
				},
				(error: unknown) => {
					pending = false;
					throw error;
				},
			);
			return Promise.race([result, deadline]);
		};
		try {
			const lease = options.lease;
			let root: CapnSessionStub;
			if (lease !== undefined) {
				// The shared hub owns the root and reports when its socket breaks.
				const session = await awaitStage(lease.session());
				if (!isCurrent(myEpoch)) return;
				root = session.root;
				const unbind = lease.onBroken(session.generation, () =>
					onBroken(myEpoch),
				);
				disposers.push(unbind);
			} else {
				root = await awaitStage(options.connect(), true);
				if (!isCurrent(myEpoch)) {
					disposeQuietly(root);
					return;
				}
				adoptStub(root, "root");
				root.onRpcBroken?.(() => onBroken(myEpoch));
			}

			// The result is already usable as a stub. Adopt it and pipeline the
			// snapshot without an extra round trip or an unowned capability.
			const conversationStub = root.openConversation(options.conversationId);
			adoptStub(conversationStub, "conversation");

			const snapshot = await awaitStage(
				conversationStub.snapshot(state.getCursor()),
			);
			if (!isCurrent(myEpoch)) return;
			recordSnapshot(snapshot);
			for (const frame of snapshot.events) deliver(frame);
			// The snapshot's cursor is authoritative even on an empty page.
			if (snapshot.cursor !== null) state.setCursor(snapshot.cursor);

			const subscription = await awaitStage(
				conversationStub.subscribe((frame) => {
					if (isCurrent(myEpoch)) deliver(frame);
				}, state.getCursor()),
				true,
			);
			if (!isCurrent(myEpoch)) {
				disposeQuietly(subscription);
				return;
			}
			adoptStub(subscription, "subscription");

			conversation = conversationStub;
			attempt = 0;
			state.resetResumeFailures();
			liveness.noteActivity();
			liveness.arm(myEpoch);
			state.setStatus("open");
		} catch {
			if (!isCurrent(myEpoch)) return;
			epoch += 1;
			liveness.stop();
			options.recordConnectFailure?.();
			disposeStubs();
			state.recordResumeFailure();
			scheduleReconnect();
		} finally {
			clearHandshakeTimerFn(handshakeTimer);
			if (cancelHandshake === cancel) cancelHandshake = null;
		}
	}

	state.setStatus("connecting");
	void establish();

	return {
		close() {
			if (closed) return;
			closed = true;
			cancelHandshake?.();
			if (timer !== null) clearTimeoutFn(timer);
			timer = null;
			liveness.stop();
			epoch += 1;
			disposeStubs();
			// Park the clean cursor before handing the lease back. The hub can
			// dispose the socket when its last lease goes, so capabilities go first.
			state.parkCursor();
			options.lease?.release();
			state.setStatus("idle");
		},
		getFrames: state.getFrames,
		getCursor: state.getCursor,
		actions: createCapnChatActions(
			() => (closed ? null : conversation),
			() => epoch,
			isCurrent,
		),
	};
}
