/**
 * Aggregate realtime status and the wake probe: what the shell's transport
 * indicator renders and what page lifecycle events check. The conversation
 * manager (`realtime-conversation-manager.ts`) owns the streams and publishes
 * into this store; this module never reads the manager.
 */

import { probeSharedCapnSessionHub } from "@/lib/capn-session-hub";
import type { ConversationStreamStatus } from "@/lib/conversation-stream";
import { createProjectionStore } from "@/lib/projection-store";

export type RealtimeStatusSnapshot = {
	/**
	 * Worst status across live capabilities, so a single degraded stream is
	 * never hidden behind a healthy one.
	 */
	status: ConversationStreamStatus;
	/**
	 * True when any live stream has failed repeatedly to connect or has stalled.
	 * The consumer contract: render it visibly and arm
	 * polling; reads stay correct, only push delivery is degraded.
	 */
	degraded: boolean;
	/** Live server-side subscriptions (streams), not components. */
	subscriptions: number;
	/** Logical subscribers multiplexed onto those subscriptions. */
	subscribers: number;
	/** Live shared Cap'n Web sockets: 0 or 1, never one per surface. */
	sockets: number;
};

const EMPTY_STATUS: RealtimeStatusSnapshot = {
	status: "idle",
	degraded: false,
	subscriptions: 0,
	subscribers: 0,
	sockets: 0,
};

function sameStatus(
	a: RealtimeStatusSnapshot,
	b: RealtimeStatusSnapshot,
): boolean {
	return (
		a.status === b.status &&
		a.degraded === b.degraded &&
		a.subscriptions === b.subscriptions &&
		a.subscribers === b.subscribers &&
		a.sockets === b.sockets
	);
}

/**
 * Aggregate status store. `reduce` returns the SAME reference when nothing
 * moved, so the shell indicator re-renders on real transitions only.
 */
const statusStore = createProjectionStore<
	RealtimeStatusSnapshot,
	RealtimeStatusSnapshot
>({
	initial: () => EMPTY_STATUS,
	reduce: (state, next) => (sameStatus(state, next) ? state : next),
});

/** Worst-first: trouble in any capability must reach the indicator. */
const STATUS_SEVERITY: Record<ConversationStreamStatus, number> = {
	idle: 0,
	open: 1,
	connecting: 2,
	reconnecting: 3,
};

type RealtimeStreamStatus = {
	readonly status: ConversationStreamStatus;
	readonly degraded: boolean;
	readonly subscribers: { readonly size: number };
};

/** Folds the manager's live streams into the one status the shell renders. */
export function publishRealtimeStatus(
	streams: readonly RealtimeStreamStatus[],
	sockets: number,
): void {
	if (streams.length === 0) {
		statusStore.apply(EMPTY_STATUS);
		return;
	}
	let worst: ConversationStreamStatus = "idle";
	let subscribers = 0;
	let degraded = false;
	for (const stream of streams) {
		subscribers += stream.subscribers.size;
		degraded = degraded || stream.degraded;
		if (STATUS_SEVERITY[stream.status] > STATUS_SEVERITY[worst]) {
			worst = stream.status;
		}
	}
	statusStore.apply({
		status: worst,
		degraded,
		subscriptions: streams.length,
		subscribers,
		sockets,
	});
}

/** Return to idle and notify now; the manager's hard reset calls this. */
export function resetRealtimeStatus(): void {
	statusStore.apply(EMPTY_STATUS);
	statusStore.flush();
}

export function subscribeRealtimeStatus(listener: () => void): () => void {
	return statusStore.subscribe(listener);
}

export function getRealtimeStatus(): RealtimeStatusSnapshot {
	return statusStore.getSnapshot();
}

/** Prove the one shared socket on browser wake; failure enters its existing retry lane. */
export function probeRealtimeConnection(): Promise<boolean> {
	return probeSharedCapnSessionHub();
}
