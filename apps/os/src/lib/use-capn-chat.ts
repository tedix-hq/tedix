import { useEffect, useRef, useState } from "react";
import type { CapnConnectFn } from "@/capnweb/contract";
import type { CapnChatActions } from "@/lib/capn-chat-actions";
import {
	getSharedTransportMetrics,
	type TransportMetrics,
} from "@/lib/capn-measurement";
import { isCapnSupported } from "@/lib/capn-socket";
import type { ConversationStreamStatus } from "@/lib/conversation-stream";
import type { StreamedOverlay } from "@/lib/overlay-state";
import { acquireConversationStream } from "@/lib/realtime-conversation-manager";
import {
	useStreamedOverlays,
	type UseStreamedOverlaysOptions,
} from "./use-streamed-overlays";

export type UseCapnChatOptions = UseStreamedOverlaysOptions & {
	enabled?: boolean;
	connect?: CapnConnectFn;
	/** Injectable for tests; defaults to the dev-only shared harness. */
	metrics?: TransportMetrics | null;
	/** Injectable backoff clock, mirroring `RealtimeStreamConfig`. */
	setTimeoutFn?: (callback: () => void, ms: number) => unknown;
	clearTimeoutFn?: (handle: unknown) => void;
};

export type UseCapnChatResult = {
	supported: boolean;
	status: ConversationStreamStatus;
	overlays: StreamedOverlay[];
	/** Canonical verbs bound to the selected conversation's lease. */
	actions: CapnChatActions | null;
};

/** Projects the shared Cap'n conversation subscription into React state. */
export function useCapnChat(
	conversationId: string | null,
	options: UseCapnChatOptions = {},
): UseCapnChatResult {
	const supported = options.connect !== undefined || isCapnSupported();
	const enabled = options.enabled ?? true;
	const [status, setStatus] = useState<ConversationStreamStatus>("idle");
	const [boundActions, setBoundActions] = useState<{
		conversationId: string;
		actions: CapnChatActions | null;
	} | null>(null);
	const actions =
		boundActions?.conversationId === conversationId
			? boundActions.actions
			: null;

	const { overlays, processLiveFrame } = useStreamedOverlays(
		conversationId,
		options,
	);

	// Read the latest transport options when acquiring a lease, without
	// reopening it when the caller supplies a new options object.
	const metrics =
		options.metrics === undefined
			? getSharedTransportMetrics()
			: options.metrics;
	const leaseOptions = {
		connect: options.connect,
		metrics,
		setTimeoutFn: options.setTimeoutFn,
		clearTimeoutFn: options.clearTimeoutFn,
	};
	const leaseOptionsRef = useRef(leaseOptions);
	leaseOptionsRef.current = leaseOptions;

	// The connection manager shares one subscription across all leases.
	useEffect(() => {
		if (!supported || !enabled || conversationId === null) {
			setStatus("idle");
			setBoundActions(null);
			return;
		}
		const lease = acquireConversationStream(
			conversationId,
			{
				onFrame: (frame) => processLiveFrame(frame.event),
				onStatus: setStatus,
			},
			leaseOptionsRef.current,
		);
		setBoundActions({ conversationId, actions: lease.getActions() });
		setStatus(lease.getStatus());
		return () => {
			lease.release();
			setBoundActions(null);
			setStatus("idle");
		};
	}, [conversationId, supported, enabled, processLiveFrame]);

	return { supported, status, overlays, actions };
}
