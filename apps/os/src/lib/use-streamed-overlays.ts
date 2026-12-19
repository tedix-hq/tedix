import type { RuntimeStreamEvent } from "@tedix/api-contract/schemas/runtime-submissions";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	createFrameCoalescer,
	defaultFrameScheduler,
	type FrameCoalescer,
	type FrameScheduler,
} from "@/lib/conversation-stream";
import {
	applyOverlayEvent,
	createOverlayState,
	listOverlays,
	type StreamedOverlay,
} from "@/lib/overlay-state";

export type UseStreamedOverlaysOptions = {
	/**
	 * Raw frame tap for consumers that fold additional state (tool cards).
	 * Receives hydrated events too, flagged by `source` so the consumer can
	 * fold tool cards from both history and the live stream.
	 */
	onFrame?: (event: RuntimeStreamEvent, source: "live" | "hydrate") => void;
	/**
	 * Historical events for ACTIVE runs, applied ONCE per conversation into
	 * the overlay state before/alongside live frames. Flows through the SAME
	 * `applyOverlayEvent` fold as live frames, so overlap with re-delivered
	 * frames is harmless (dedupe by sequence / idempotent finalization).
	 * Events not relevant to overlays are ignored as usual. Leave undefined
	 * (or empty) until loaded — the once-per-conversation guard arms on the
	 * first non-empty batch.
	 */
	hydrate?: RuntimeStreamEvent[];
	/**
	 * Runs EXEMPT from the `since` cutoff: a frame whose `event.runId` is in
	 * this list is processed even when created before `since`, so a reload
	 * mid-run streams the remainder of an in-flight turn. Everything else
	 * keeps the storm-guard cutoff.
	 */
	activeRunIds?: string[];
	/**
	 * Epoch ms cutoff: events created before it are ignored entirely (unless
	 * their run is in `activeRunIds`). The conversation stream replays history
	 * on first connect; without a cutoff every historical durable event would
	 * fire an invalidation and storm the API (observed live: hundreds of
	 * refetches, 429s). The transcript owns history via readMessages; the
	 * stream only needs NOW.
	 */
	since?: number;
	frameScheduler?: FrameScheduler;
};

/** Folds live and hydrated frames into frame-coalesced assistant overlays. */
export function useStreamedOverlays(
	conversationId: string | null,
	options: UseStreamedOverlaysOptions,
) {
	const stateRef = useRef(createOverlayState());
	const [overlays, setOverlays] = useState<StreamedOverlay[]>([]);
	const hydratedForRef = useRef<string | null>(null);

	const coalescerRef = useRef<FrameCoalescer | null>(null);
	const frameSchedulerRef = useRef(options.frameScheduler);
	frameSchedulerRef.current = options.frameScheduler;
	const ensureCoalescer = useCallback((): FrameCoalescer => {
		coalescerRef.current ??= createFrameCoalescer(() => {
			setOverlays(listOverlays(stateRef.current));
		}, frameSchedulerRef.current ?? defaultFrameScheduler);
		return coalescerRef.current;
	}, []);
	ensureCoalescer();
	// StrictMode can run setup again without a render. Clear the disposed
	// coalescer so the next setup can schedule frames.
	useEffect(() => {
		const coalescer = ensureCoalescer();
		return () => {
			coalescer.dispose();
			if (coalescerRef.current === coalescer) coalescerRef.current = null;
		};
	}, [ensureCoalescer]);

	// A stable frame handler reads the latest filters and frame tap.
	const optionsRef = useRef(options);
	optionsRef.current = options;

	const foldFrame = useCallback(
		(event: RuntimeStreamEvent, source: "live" | "hydrate") => {
			optionsRef.current.onFrame?.(event, source);
			if (applyOverlayEvent(stateRef.current, event)) {
				coalescerRef.current?.schedule();
			}
		},
		[],
	);
	const processLiveFrame = useCallback(
		(event: RuntimeStreamEvent) => {
			const current = optionsRef.current;
			if (
				current.since !== undefined &&
				Date.parse(event.createdAt) < current.since &&
				!(
					typeof event.runId === "string" &&
					current.activeRunIds?.includes(event.runId) === true
				)
			) {
				return;
			}
			foldFrame(event, "live");
		},
		[foldFrame],
	);

	// New conversation → fresh overlay state and a fresh hydration slot.
	useEffect(() => {
		stateRef.current = createOverlayState();
		setOverlays([]);
		hydratedForRef.current = null;
	}, [conversationId]);

	// Hydration: fold historical active-run events through the SAME reducer as
	// live frames, exactly once per conversation. No `since` filter: the caller
	// curated the batch.
	const hydrate = options.hydrate;
	useEffect(() => {
		if (conversationId === null) return;
		if (hydrate === undefined || hydrate.length === 0) return;
		if (hydratedForRef.current === conversationId) return;
		// The first render after a switch can still carry the old thread's batch.
		// Leave the hydration slot open until the new thread's events arrive.
		const own = hydrate.filter(
			(event) =>
				typeof event.conversationId !== "string" ||
				event.conversationId === conversationId,
		);
		if (own.length === 0) return;
		hydratedForRef.current = conversationId;
		for (const event of own) {
			foldFrame(event, "hydrate");
		}
	}, [conversationId, hydrate, foldFrame]);

	return { overlays, processLiveFrame };
}
