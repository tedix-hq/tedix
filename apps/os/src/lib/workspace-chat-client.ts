import type { WorkspaceChatPinChange } from "@tedix/api-contract/schemas/workspace-chat-pins";
import type { WorkspaceChatAttachmentInput } from "@tedix/api-contract/schemas/workspace-files";
import type { ModelReasoningEffort } from "@tedix/api-contract/schemas/model-catalog";
/**
 * The browser side of a workspace object's chat lane.
 *
 * One socket per chat pane, reused for conversation changes in its workspace.
 * It subscribes with the last folded seq and folds replay and live frames
 * through the same reducer. When the socket
 * drops it reconnects on the shared backoff ladder (`nextBackoffDelayMs`) with
 * the cursor it already has. Nothing is lost on a drop: the object replays the
 * gap, in pages when the gap is large (`replay.more`), and this side asks for
 * each next page. The UI shows "Reconnecting" while this runs and never a dead
 * end.
 *
 * A connection counts as open only once the object answered `hello` (the
 * reference runtime proves each candidate with a ping before trusting it). A
 * socket that stays silent for longer than `LIVENESS_IDLE_MS` is pinged, and
 * dropped if the pong does not come, so a dead server behind a healthy socket
 * is caught as well.
 */

import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { openChatSocket } from "./workspace-chat-boot-socket";
import { workspaceChatSocketUrl } from "./workspace-chat-path";
import type {
	ApprovalDecision,
	QueuedMessageChange,
	WorkspaceChatClientMessage,
} from "./workspace-chat-protocol";
import type { StagedOutputPreview } from "./workspace-chat-staged";
import {
	initialWorkspaceChatState,
	type PendingChatFile,
	type WorkspaceChatState,
} from "./workspace-chat-state";
import { type WorkspaceChatCore, send } from "./workspace-chat-core";
import {
	cancelTurn,
	changeHistory,
	changeQueuedMessage,
	decide,
	dismissApprovalNotice,
	forkConversation,
	readStaged,
	restoreWaitingSends,
	sendTurn,
	trackWork,
	selectInvestigationOffer,
} from "./workspace-chat-sends";
import { takeKeptChat } from "./workspace-chat-memory";
import { loadEarlier } from "./workspace-chat-sequence";
import {
	close,
	dropSocket,
	establish,
	retry,
	selectConversation,
} from "./workspace-chat-socket";

export const WORKSPACE_CHAT_HELLO_TIMEOUT_MS = 15_000;
export const WORKSPACE_CHAT_HISTORY_PAGE = 40;

export type WorkspaceChatConnection =
	| { phase: "connecting"; attempt: number }
	| { phase: "open"; since: number }
	| { phase: "reconnecting"; attempt: number; nextTryAt: number }
	/** This origin has no object lane yet; the ladder is parked until `retry()`. */
	| { phase: "unavailable" }
	| { phase: "closed" };

export type WorkspaceChatSnapshot = {
	state: WorkspaceChatState;
	connection: WorkspaceChatConnection;
	/** True until the object has replayed everything up to its cursor. */
	catchingUp: boolean;
	/** Messages from an earlier visit are shown while it catches up. */
	remembered?: boolean;
};

export type SocketLike = {
	readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	onopen: ((event: Event) => void) | null;
	onmessage: ((event: MessageEvent) => void) | null;
	onclose: ((event: CloseEvent) => void) | null;
	onerror: ((event: Event) => void) | null;
};

export type WorkspaceChatClientOptions = {
	workspaceId: string;
	conversationId: string | null;
	origin?: string;
	/** Test seams. */
	createSocket?: (url: string) => SocketLike;
	setTimeoutFn?: (callback: () => void, ms: number) => unknown;
	clearTimeoutFn?: (handle: unknown) => void;
	nowFn?: () => number;
	randomFn?: () => number;
	newId?: () => string;
	/** Probe fetch for the lane; defaults to the page's fetch. */
	fetchFn?: (url: string) => Promise<{ ok: boolean; json(): Promise<unknown> }>;
	/** Batches token renders; defaults to an animation frame. */
	scheduleFrame?: (callback: () => void) => void;
	/**
	 * A write to a file, an app or the person's settings completed. The tool is
	 * absent for an approved write, whose event does not name it.
	 */
	onOutputChanged?: (tool?: string) => void;
};

export type WorkspaceChatClient = {
	/** Leave `unavailable` and try to connect again now. */
	retry(): void;
	getSnapshot(): WorkspaceChatSnapshot;
	/** The conversation this socket follows; set by the object on the first turn. */
	getConversationId(): string | null;
	/** Reuse the socket if its preceding subscription and requests have settled. */
	selectConversation?(conversationId: string | null): boolean;
	subscribe(listener: () => void): () => void;
	/** Returns the client turn id; the object echoes it in `turn.accepted`. */
	sendTurn(input: {
		sideChatParentId?: string;
		retryOfTurnId?: string;
		continueOfTurnId?: string;
		resumeWorkItemId?: string;
		resumeReadOfTurnId?: string;
		text: string;
		/** The id a new chat takes, or the chat that already has it. */
		newConversationId?: string;
		initialApprovalMode?: ApprovalMode;
		/** A new chat only: it reads and keeps no memory. */
		withoutMemory?: true;
		newConversation?: boolean;
		tediId?: string;
		/** The person chose the workspace agent over the default tedi. */
		answerer?: "agent";
		modelId?: string;
		reasoningEffort?: ModelReasoningEffort;
		delivery?: "queue";
		/** Another chat starts after this one; say so if this one fails. */
		alongside?: true;
		attachments?: WorkspaceChatAttachmentInput[];
		/** The same files with titles, shown while the message sends. */
		pendingFiles?: PendingChatFile[];
		/** The workspace app the person asked from. */
		fromAppId?: string;
		focus?: Extract<WorkspaceChatClientMessage, { type: "send_turn" }>["focus"];
		backgroundTask?: Extract<
			WorkspaceChatClientMessage,
			{ type: "send_turn" }
		>["backgroundTask"];
	}): string;
	/** `likeThis` also approves the same kind of action for the rest of that turn. */
	decideApproval(
		approvalId: string,
		decision: ApprovalDecision,
		options?: { likeThis?: boolean; alwaysAllow?: boolean },
	): void;
	/** Remember this person's approval mode for one conversation. */
	setApprovalMode(conversationId: string, mode: ApprovalMode): void;
	readStaged?(approvalId: string): Promise<StagedOutputPreview | null>;
	removeCommandRule?(ruleId: string): void;
	/** Pins a message, changes its note, or with `note: null` unpins it. */
	setMessagePin?(conversationId: string, pin: WorkspaceChatPinChange): void;
	/**
	 * Decide several approvals one after another, in the order given. The
	 * object stops at the first that fails; the snapshot's `approvalRun` shows
	 * the run while it works and `approvalNotice` says where it stopped.
	 */
	decideApprovals(approvalIds: string[], decision: ApprovalDecision): void;
	/** The person has read what the last decision reported. */
	dismissApprovalNotice(): void;
	cancelTurn(turnId: string): void;
	/** A new chat with this one through its last reply; resolves to its id. */
	forkConversation?(conversationId: string): Promise<string>;
	changeQueuedMessage(change: QueuedMessageChange): boolean;
	trackWork(offerId: string, doneWhen: string, projectId?: string): boolean;
	/** Choose a blocked investigation's read-only file search; runs once. */
	selectInvestigationOffer(offerId: string): boolean;
	/** Rename, archive, restore, delete, snooze or settle a conversation. */
	changeConversation(change: ConversationChange): void;
	/**
	 * "Edit from here" (`rewind`) or "Fork from here" (`fork`) at one turn of
	 * the open chat. Resolves with the id of the chat to show.
	 */
	changeHistory(action: "rewind" | "fork", turnId: string): Promise<string>;
	loadEarlier(): void;
	/** Drop the socket now; the ladder reconnects. Used by the drop test. */
	forceDrop(): void;
	close(): void;
};

export type ConversationChange = Extract<
	WorkspaceChatClientMessage,
	{
		type:
			| "rename_conversation"
			| "archive_conversation"
			| "delete_conversation"
			| "set_chat_state";
	}
>;

export function createWorkspaceChatClient(
	options: WorkspaceChatClientOptions,
): WorkspaceChatClient {
	const origin = options.origin ?? window.location.origin;
	const connection: WorkspaceChatConnection = {
		phase: "connecting",
		attempt: 0,
	};
	const kept = takeKeptChat(options.workspaceId, options.conversationId);
	const state = kept ?? initialWorkspaceChatState(options.conversationId);
	const remembered = kept !== null;
	const core: WorkspaceChatCore = {
		options,
		url: workspaceChatSocketUrl(origin, options.workspaceId),
		createSocket: options.createSocket ?? openChatSocket,
		setTimeoutFn:
			options.setTimeoutFn ?? ((callback, ms) => setTimeout(callback, ms)),
		clearTimeoutFn:
			options.clearTimeoutFn ?? ((handle) => clearTimeout(handle as number)),
		nowFn: options.nowFn ?? (() => Date.now()),
		randomFn: options.randomFn ?? Math.random,
		newId: options.newId ?? (() => crypto.randomUUID()),
		fetchFn:
			options.fetchFn ??
			((probeUrl) =>
				fetch(probeUrl, {
					credentials: "include",
					signal: AbortSignal.timeout(10_000),
				})),
		scheduleFrame:
			options.scheduleFrame ??
			(typeof requestAnimationFrame === "function"
				? (callback) => void requestAnimationFrame(callback)
				: (callback) => void setTimeout(callback, 16)),
		helloTimeoutMs: WORKSPACE_CHAT_HELLO_TIMEOUT_MS,
		historyPage: WORKSPACE_CHAT_HISTORY_PAGE,
		conversationId: options.conversationId,
		state,
		connection,
		catchingUp: true,
		replayCursor: null,
		selecting: false,
		remembered,
		snapshot: { state, connection, catchingUp: true, remembered },
		listeners: new Set(),
		socket: null,
		closed: false,
		attempt: 0,
		openedAt: 0,
		sawOpen: false,
		retryTimer: null,
		helloTimer: null,
		livenessTimer: null,
		pongTimer: null,
		outbox: new Map(),
		alongside: new Set(),
		restored: new Set(),
		leaving: false,
		stopOnline: () => {},
		draftEvents: [],
		runs: new Map(),
		historyRequests: new Map(),
		stagedRead: null,
		completedSteps: new Map(),
		notifiedOutputSteps: new Set(),
		frameScheduled: false,
		dirty: false,
		stopping: null,
	};

	restoreWaitingSends(core);
	// The next try can be 30 seconds away when the connection returns.
	const onOnline = () => retry(core);
	globalThis.addEventListener?.("online", onOnline);
	core.stopOnline = () => globalThis.removeEventListener?.("online", onOnline);
	establish(core);

	return {
		getSnapshot: () => core.snapshot,
		getConversationId: () => core.conversationId,
		selectConversation: (nextId) => selectConversation(core, nextId),
		subscribe(listener) {
			core.listeners.add(listener);
			return () => core.listeners.delete(listener);
		},
		sendTurn: (input) => sendTurn(core, input),
		decideApproval(approvalId, decision, options) {
			decide(core, [approvalId], decision, options);
		},
		removeCommandRule(ruleId) {
			send(core, { type: "remove_command_rule", ruleId });
		},
		setMessagePin(conversationId, pin) {
			send(core, { type: "set_message_pin", conversationId, pin });
		},
		setApprovalMode(conversationId, mode) {
			send(core, { type: "set_approval_mode", conversationId, mode });
		},
		decideApprovals(approvalIds, decision) {
			if (approvalIds.length === 0) return;
			decide(core, approvalIds, decision);
		},
		dismissApprovalNotice: () => dismissApprovalNotice(core),
		cancelTurn: (turnId) => cancelTurn(core, turnId),
		forkConversation: (conversationId) =>
			forkConversation(core, conversationId),
		changeQueuedMessage: (change) => changeQueuedMessage(core, change),
		trackWork: (offerId, doneWhen, projectId) =>
			trackWork(core, offerId, doneWhen, projectId),
		selectInvestigationOffer: (offerId) =>
			selectInvestigationOffer(core, offerId),
		changeConversation(change) {
			send(core, change);
		},
		changeHistory: (action, turnId) => changeHistory(core, action, turnId),
		readStaged: (approvalId) => readStaged(core, approvalId),
		loadEarlier: () => loadEarlier(core),
		retry: () => retry(core),
		forceDrop() {
			dropSocket(core, "forced");
		},
		close: () => close(core),
	};
}
