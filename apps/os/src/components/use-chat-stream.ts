import { useEffect, useRef, useState, type RefObject } from "react";
import { osChatReadApi } from "@/lib/api";
import {
	pruneDepartedRunFrames,
	TOOL_EVENT_KINDS,
} from "@/components/chat-tool-call-state";
import type { RuntimeStreamEvent } from "@tedix/api-contract/schemas/runtime-submissions";
import { useChatTransport } from "@/lib/use-chat-transport";
import { useRealtimeStatus, useRealtimeSurface } from "@/lib/use-realtime";
import { useIsRunActive } from "@/components/chat-polling";
import {
	HYDRATE_RUN_EVENTS_TAIL,
	appendHydrateEvents,
	shouldHydrateRun,
} from "@/components/chat-transcript";

export function useChatStream({
	conversationId,
	pendingRunId,
	cacheConversationRef,
	pollingVisible,
}: {
	conversationId: string | null;
	pendingRunId: string | null;
	cacheConversationRef: RefObject<string | null>;
	pollingVisible: boolean;
}) {
	// One event stream feeds the provisional overlay, the tool-card fold, and
	// durable-event invalidations. Canonical run-set reconciliation remains as a
	// low-frequency backstop for state changes outside that run-local stream.
	const toolFramesRef = useRef(new Map<string, RuntimeStreamEvent>());
	const [toolFrameCount, setToolFrameCount] = useState(0);
	// Runs ever observed active — the prune baseline for departed-run frames.
	const seenActiveRunIdsRef = useRef(new Set<string>());
	const streamSinceRef = useRef(Date.now());
	// L5 reload-mid-run restoration: active runs whose recent events were
	// already fetched (once per run), and the collected events handed to the
	// overlay hook as `hydrate`.
	const hydratedRunIdsRef = useRef(new Set<string>());
	const [hydrateEvents, setHydrateEvents] = useState<RuntimeStreamEvent[]>([]);
	// Durable events no longer invalidate from here. The global connection
	// manager's pump patches the run set and the transcript in place from the
	// same frames this hook folds into overlays (`use-realtime.ts`), so the
	// trailing throttle that existed to soften a broad invalidation is gone
	// with the broad invalidation.
	// The pump lease only; the reconnect signal below comes from this
	// conversation's own stream, never from the worst-first aggregate.
	const realtimeSurface = useRealtimeSurface({ conversationId });
	useEffect(() => {
		toolFramesRef.current = new Map();
		setToolFrameCount(0);
		seenActiveRunIdsRef.current = new Set();
		hydratedRunIdsRef.current = new Set();
		setHydrateEvents([]);
	}, [conversationId]);

	// Degraded-mode polling: when the Cap'n Web stream cannot establish (WS
	// blocked, server regression, a dev origin with no `/capn`), the connection
	// manager flips `degraded` and accelerates the run-set reconciliation below
	// plus transcript refetch. While the subscription is open its server-side
	// run-set refresh owns reconciliation; the browser does not duplicate it.
	const realtimeDegraded = useRealtimeStatus().degraded;

	const { isActive, activeRunIds, runSet, runReadStatus } = useIsRunActive(
		conversationId,
		pendingRunId !== null,
		realtimeDegraded,
		realtimeSurface.status === "open",
	);
	// Live-card pruning: when a run leaves the active set its tool frames are
	// dropped — durable evidence lives in the transcript and run detail, so a
	// long-lived tab never accumulates stale cards below fresh messages.
	useEffect(() => {
		if (runSet === undefined) return;
		const changed = pruneDepartedRunFrames(
			toolFramesRef.current,
			seenActiveRunIdsRef.current,
			activeRunIds,
		);
		if (changed) setToolFrameCount(toolFramesRef.current.size);
	}, [runSet, activeRunIds]);

	// Reload-mid-run restoration: when the run set reports active runs on
	// mount or after a conversation switch, fetch each run's recent durable
	// events once (hydrate-once guard) and feed them to the overlay hook —
	// a hard reload during generation shows the partial assistant text
	// immediately while the live stream (since-cutoff-exempt via
	// `activeRunIds`) continues the remainder of the turn.
	useEffect(() => {
		if (conversationId === null || activeRunIds.length === 0) return;
		const toHydrate = activeRunIds.filter((runId) =>
			shouldHydrateRun(hydratedRunIdsRef.current, runId),
		);
		if (toHydrate.length === 0) return;
		const hydratedFor = conversationId;
		void Promise.all(
			toHydrate.map(async (runId) => {
				try {
					const output = await osChatReadApi.kernelRuntime.readRunEvents({
						runId,
						tail: HYDRATE_RUN_EVENTS_TAIL,
					});
					return output.events;
				} catch {
					// Non-fatal: live frames still arrive; un-mark so a later
					// run-set refresh may retry this run's hydration.
					hydratedRunIdsRef.current.delete(runId);
					return [];
				}
			}),
		).then((eventLists) => {
			// The conversation switched while the fetch was in flight — the
			// per-conversation reset already cleared the hydrate state.
			if (cacheConversationRef.current !== hydratedFor) return;
			const events = eventLists.flat();
			if (events.length === 0) return;
			setHydrateEvents((previous) => appendHydrateEvents(previous, events));
		});
	}, [conversationId, activeRunIds]);

	// Transport seam: the Cap'n Web projection — overlays
	// plus canonical-verb actions, with mutations falling back to the identical
	// oRPC calls whenever the socket is down.
	const {
		overlays,
		status: conversationStreamStatus,
		actions: transportActions,
		heldSendKeys,
		recordRendered,
	} = useChatTransport(conversationId, {
		enabled: pollingVisible,
		// Both live and hydrated frames land here (source: "live" | "hydrate")
		// and fold into the same id-keyed tool-card map — re-delivery across
		// sources is a plain overwrite, never a duplicate card.
		onFrame: (event) => {
			if (!TOOL_EVENT_KINDS.has(event.kind)) return;
			toolFramesRef.current.set(event.id, event);
			setToolFrameCount(toolFramesRef.current.size);
		},
		since: streamSinceRef.current,
		// Historical events of active runs, applied once (idempotent with any
		// re-delivered stream frames).
		hydrate: hydrateEvents,
		// In-flight runs bypass the `since` storm-guard cutoff so a reload
		// mid-run streams the remainder of the turn.
		activeRunIds,
	});
	return {
		isActive,
		activeRunIds,
		runSet,
		runReadStatus,
		realtimeDegraded,
		overlays,
		conversationStreamStatus,
		transportActions,
		heldSendKeys,
		recordRendered,
		toolFramesRef,
		toolFrameCount,
	};
}
