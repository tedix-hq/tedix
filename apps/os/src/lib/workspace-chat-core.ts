/**
 * The state one workspace chat client shares across its socket, sequence and
 * send modules. `createWorkspaceChatClient` builds it; the modules mutate it.
 */

import type {
	SocketLike,
	WorkspaceChatClientOptions,
	WorkspaceChatConnection,
	WorkspaceChatSnapshot,
} from "./workspace-chat-client";
import type {
	WorkspaceChatClientMessage,
	WorkspaceChatLedgerEvent,
} from "./workspace-chat-protocol";
import type { StagedOutputPreview } from "./workspace-chat-staged";
import type { ApprovalRun, WorkspaceChatState } from "./workspace-chat-state";

const OPEN = 1;

export type WorkspaceChatCore = {
	readonly options: WorkspaceChatClientOptions;
	readonly url: string;
	readonly createSocket: (url: string) => SocketLike;
	readonly setTimeoutFn: (callback: () => void, ms: number) => unknown;
	readonly clearTimeoutFn: (handle: unknown) => void;
	readonly nowFn: () => number;
	readonly randomFn: () => number;
	readonly newId: () => string;
	readonly fetchFn: (
		url: string,
	) => Promise<{ ok: boolean; json(): Promise<unknown> }>;
	readonly scheduleFrame: (callback: () => void) => void;
	readonly helloTimeoutMs: number;
	readonly historyPage: number;

	conversationId: string | null;
	state: WorkspaceChatState;
	connection: WorkspaceChatConnection;
	catchingUp: boolean;
	/**
	 * How far a paged replay has come, until it is caught up. Live frames arrive
	 * between its pages and move `state.cursor` past events not replayed yet, so
	 * a drop in the middle resumes from here instead.
	 */
	replayCursor: number | null;
	selecting: boolean;
	/**
	 * The chat on screen was kept from an earlier visit and the object has not
	 * confirmed it yet: it is still to check access and send what is new.
	 */
	remembered: boolean;
	snapshot: WorkspaceChatSnapshot;
	readonly listeners: Set<() => void>;

	socket: SocketLike | null;
	closed: boolean;
	attempt: number;
	openedAt: number;
	/** The current attempt's socket opened but the object never said hello. */
	sawOpen: boolean;
	retryTimer: unknown;
	helloTimer: unknown;
	livenessTimer: unknown;
	pongTimer: unknown;
	/**
	 * Keep sends until acceptance, including when the socket drops after commit.
	 * The object uses clientTurnId as its idempotent turn id on a retry.
	 */
	/** Sends whose chat the pane does not follow. */
	readonly alongside: Set<string>;
	readonly outbox: Map<
		string,
		Extract<WorkspaceChatClientMessage, { type: "send_turn" }>
	>;
	/** Sends an earlier page left; the message box no longer holds their text. */
	readonly restored: Set<string>;
	/** Nobody shows this chat any more; it stays until its sends are confirmed. */
	leaving: boolean;
	/** Stops listening for the browser to be back online. */
	stopOnline: () => void;
	draftEvents: WorkspaceChatLedgerEvent[];
	/** Rewinds and forks not answered yet, by request id. */
	readonly historyRequests: Map<
		string,
		{ resolve(conversationId: string): void; reject(error: Error): void }
	>;
	/** Decisions sent and not answered yet, by run id. */
	readonly runs: Map<string, ApprovalRun>;
	stagedRead: {
		approvalId: string;
		requestId: string;
		finish(preview: StagedOutputPreview | null): void;
	} | null;
	readonly completedSteps: Map<
		string,
		Extract<WorkspaceChatLedgerEvent, { type: "step.finished" }>
	>;
	readonly notifiedOutputSteps: Set<string>;
	/** Frames folded between animation frames; one render per frame. */
	frameScheduled: boolean;
	dirty: boolean;
	stopping: {
		turnId: string;
		reply: string;
		replyThroughSeq: number;
	} | null;
};

export function publish(core: WorkspaceChatCore): void {
	core.dirty = false;
	const turn =
		core.stopping &&
		core.state.turns.find(({ turnId }) => turnId === core.stopping?.turnId);
	if (turn && turn.status !== "running") core.stopping = null;
	const frozen = core.stopping;
	const shown =
		turn && frozen
			? {
					...core.state,
					turns: core.state.turns.map((item) =>
						item === turn
							? {
									...turn,
									reply: frozen.reply,
									replyThroughSeq: frozen.replyThroughSeq,
								}
							: item,
					),
				}
			: core.state;
	core.snapshot = {
		state: shown,
		connection: core.connection,
		catchingUp: core.catchingUp,
		remembered: core.remembered,
	};
	for (const listener of core.listeners) listener();
}

export function scheduleRender(core: WorkspaceChatCore): void {
	core.dirty = true;
	if (core.frameScheduled) return;
	core.frameScheduled = true;
	core.scheduleFrame(() => {
		core.frameScheduled = false;
		if (core.dirty && !core.closed) {
			core.dirty = false;
			publish(core);
		}
	});
}

/**
 * A chat's opening frames arrive together. Draw them once, not once while the
 * page still says it is loading and again when the last one is handled.
 */
export function publishOpening(core: WorkspaceChatCore): void {
	if (core.catchingUp) scheduleRender(core);
	else publish(core);
}

export function setConnection(
	core: WorkspaceChatCore,
	next: WorkspaceChatConnection,
): void {
	if (next.phase !== "open") core.stagedRead?.finish(null);
	core.connection = next;
	publish(core);
}

export function send(
	core: WorkspaceChatCore,
	message: WorkspaceChatClientMessage,
): boolean {
	if (!core.socket || core.socket.readyState !== OPEN) return false;
	core.socket.send(JSON.stringify(message));
	return true;
}
