import type { WorkspaceChatPin } from "@tedix/api-contract/schemas/workspace-chat-pins";
import type { WorkspaceChatPersonState } from "@tedix/api-contract/schemas/workspace-chat-state";
import type { WorkspaceChatModelChoice } from "@tedix/api-contract/schemas/model-catalog";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { GuestBrowserView } from "@tedix/api-contract/schemas/tedi-guest-turn";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import type { WorkspaceCommandRule } from "@tedix/api-contract/schemas/workspace-machine";
import type { OutputDetail } from "./data-port";
import type { AuthorKind, UsageTotals, WireEvent } from "./wire-events";

/** A person's approval mode in this workspace and the loosest they may pick. */
export interface ApprovalModeState {
	mode: ApprovalMode;
	backgroundMode?: ApprovalMode;
	highest: ApprovalMode;
}

/** Frames without a seq: not in the ledger. */
export type BrowserViewFrame = {
	type: "browser.view";
	conversationId: string;
	turnId: string;
	view: GuestBrowserView | null;
};

export type WireControlFrame =
	| BrowserViewFrame
	| {
			type: "browser.presentation";
			conversationId: string;
			revision: string;
	  }
	| {
			/** Sent to the person who asked, after their reply; never in the ledger. */
			type: "next_message.suggested";
			conversationId: string;
			turnId: string;
			text: string;
	  }
	| {
			type: "staged.output";
			approvalId: string;
			requestId?: string;
			preview: {
				output: OutputDetail;
				baseRevision: number | null;
				baseContent: OsOutputContent | null;
			} | null;
	  }
	| {
			type: "hello";
			cursor: number;
			serverTime: string;
			conversations: ConversationSummary[];
			/** Archived conversations, each with `archivedAt`; not in `conversations`. */
			archived?: ConversationSummary[];
			/**
			 * Every request in the workspace waiting for a person up to `cursor`,
			 * oldest first, whichever conversation asked.
			 */
			waiting: WaitingApproval[];
			/**
			 * Absent on the first hello, which opens the chat at once; a second one
			 * brings the models and the approval mode.
			 */
			models?: WorkspaceChatModelChoice[];
			/** The whole workspace, archived conversations included, up to `cursor`. */
			usage?: UsageTotals;
			/** The person's approval mode in the subscribed conversation. */
			approvalMode?: ApprovalModeState & { conversationId: string | null };
			/** The model last asked for in the subscribed conversation. */
			conversationModel?: {
				conversationId: string;
				modelId: string;
				ownModel?: true;
			};
			commandRules?: WorkspaceCommandRule[];
			/** The reader's own snooze, settle and unread state. */
			chatStates?: WorkspaceChatPersonState[];
			/**
			 * The id this connection's turns are written under; a turn whose
			 * `authorId` matches is the reader's own. Absent for anyone but a person.
			 */
			viewerId?: string;
	  }
	| ({
			/** The answer to `set_approval_mode`, sent to the socket that set it. */
			type: "approval_mode";
			conversationId: string;
	  } & ApprovalModeState)
	| { type: "command_rules"; rules: WorkspaceCommandRule[] }
	/** The reader's whole chat state, after it changed anywhere. */
	| { type: "chat_states"; states: WorkspaceChatPersonState[] }
	/** The open chat's pinned messages: on subscribe and after every change. */
	| {
			type: "chat_pins";
			conversationId: string;
			pins: WorkspaceChatPin[];
	  }
	| {
			/** A rewind or fork is done; `conversationId` is the chat to show. */
			type: "history.changed";
			requestId: string;
			conversationId: string;
	  }
	| {
			/**
			 * A conversation and everything in it is gone. Its events left the
			 * ledger with it, so this is a control frame; every open chat gets it.
			 */
			type: "conversation.deleted";
			conversationId: string;
			/** The ledger position `usage` is counted up to. */
			cursor: number;
			/** The workspace's usage without the deleted conversation. */
			usage?: UsageTotals;
	  }
	| { type: "caught_up"; cursor: number; conversationId: string | null }
	| {
			/**
			 * The replay stopped at `cursor` with events still to come. The client
			 * subscribes again from it, so no page outgrows the object's memory.
			 */
			type: "replay.more";
			cursor: number;
			conversationId: string | null;
	  }
	| {
			type: "ledger.page";
			conversationId: string;
			events: WireEvent[];
			hasMore: boolean;
	  }
	| {
			type: "turn.accepted";
			clientTurnId: string;
			turnId: string;
			conversationId: string;
	  }
	| {
			/**
			 * The answer to `decide_approval` and `decide_approvals`, sent to the
			 * socket that decided: how far the run got and why it stopped.
			 */
			type: "approvals.decided";
			runId?: string;
			decision: "approve" | "deny";
			/** How many requests the run was given. */
			total: number;
			/** How many of them this run decided itself and, on approve, applied. */
			done: number;
			/** How many someone else had decided first; those were left as they are. */
			alreadyDecided: number;
			/** Where the run stopped; every request after it still waits. */
			stopped?: {
				approvalId: string;
				reason: "failed" | "unknown" | "decided_otherwise";
				error?: string;
			};
	  }
	| { type: "pong" }
	| {
			type: "error";
			code: string;
			message: string;
			clientTurnId?: string;
			requestId?: string;
			/** The models offered now, when the message's own model is gone. */
			models?: WorkspaceChatModelChoice[];
	  };

/** A request waiting for a person, as its `approval.requested` event told it. */
export interface WaitingApproval {
	requester?: { id: string; kind: AuthorKind };
	actingTediId?: string;
	approvalId: string;
	conversationId: string;
	turnId: string;
	stepId: string;
	title: string;
	reason: string;
	reviewExplanation?: string;
	policy?: string;
	input?: unknown;
	target?: { id: string; title: string };
	/** When it was asked for. */
	at: string;
}

export interface ConversationSummary {
	id: string;
	title: string | null;
	updatedAt: string;
	lastTurnAt: string | null;
	/** A turn in this conversation is still working. */
	running?: boolean;
	/** How many changes in this conversation wait for a decision. */
	pendingApprovals?: number;
	/** Set while the conversation is archived. */
	archivedAt?: string;
	pinnedAt?: string;
	/** An imported side conversation or a continuation of an import. */
	importedSideChat?: true;
	sideChatParentId?: string;
	/** The chat reads and keeps no memory. */
	withoutMemory?: true;
	/** Absent until a reply in this conversation reports usage. */
	usage?: UsageTotals;
	/**
	 * Set when the first message came from an agent rather than a person: a
	 * tedi (`id` is the tedi) or a connected app's agent. It never changes, so
	 * the conversation stays that agent's run when a person writes in it later.
	 */
	startedBy?: { kind: "tedi" | "agent"; id: string };
	/** The conversation's recipient; null for the workspace agent. */
	tediId: string | null;
	/** The subscribed chat, sent from past the newest page. */
	olderThanPage?: true;
}
