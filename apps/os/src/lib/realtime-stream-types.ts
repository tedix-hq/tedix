import type { CapnConnectFn } from "@/capnweb/contract";
import type { CapnChatActions } from "@/lib/capn-chat-actions";
import type { TransportMetrics } from "@/lib/capn-measurement";
import type { ConversationStreamStatus } from "@/lib/conversation-stream";

export type RealtimeLease = {
	/** Idempotent. The last release closes the underlying stream. */
	release(): void;
	getStatus(): ConversationStreamStatus;
	getGeneration(): number;
	/** Canonical-verb passthroughs; null while connecting. */
	getActions(): CapnChatActions | null;
};

/**
 * Transport test seams. Only the first acquirer configures the shared stream;
 * re-dialing on a later acquirer's options would defeat the ref count.
 */
export type RealtimeStreamConfig = {
	connect?: CapnConnectFn;
	metrics?: TransportMetrics | null;
	setTimeoutFn?: (callback: () => void, ms: number) => unknown;
	clearTimeoutFn?: (handle: unknown) => void;
	setLivenessTimerFn?: (callback: () => void, ms: number) => unknown;
	clearLivenessTimerFn?: (handle: unknown) => void;
	nowFn?: () => number;
	randomFn?: () => number;
};
