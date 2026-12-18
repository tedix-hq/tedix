import type { WorkspaceCommandRule } from "@tedix/api-contract/schemas/workspace-machine";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type {
	ConversationWorkCard,
	StartWorkspaceRun,
	TrackWorkDraft,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import type { StagedAppDraft } from "@tedix/api-contract/schemas/workspace-app-draft";
import type {
	WorkspaceChatAttachment,
	WorkspaceChatAttachmentInput,
} from "@tedix/api-contract/schemas/workspace-files";
/**
 * The frames the chat UI reads and writes. Names follow the proposal from the
 * chat UI item (cc93f558): one reducer builds both history and live view.
 */

import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OutputDetail } from "./data-port";

export type AuthorKind = "person" | "tedi";

/** What the review card shows for one staged change. */
export interface StagedCard {
	kind: "output" | "work" | "file_action";
	/** Nothing decided by then expires, and nothing is applied. */
	expiresAt: string;
	/** Lines the staged file adds and removes, at most a few of each. */
	diff?: {
		added: string[];
		removed: string[];
		moreAdded?: number;
		moreRemoved?: number;
	};
	/** The staged change this one builds on. */
	dependsOn?: string;
}

export interface WireEventBase {
	/** Object-wide, monotonic, never reused. */
	seq: number;
	at: string;
	conversationId: string;
	turnId?: string;
}

export interface TurnUsage {
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens?: number;
	partial?: boolean;
	/** Governed-rate price of the finished turn, in US dollars. */
	costUsd?: number;
	/** Why the finished turn has no price; set exactly when `costUsd` is absent. */
	costUnavailable?: string;
}

/** What finished replies have used so far, summed from their `assistant.done` usage. */
export interface UsageTotals {
	inputTokens: number;
	outputTokens: number;
	/** Sum of the priced replies, in US dollars; absent when none has a price. */
	costUsd?: number;
	/** Replies with usage but no price, so `costUsd` covers only part of it. */
	unpricedReplies?: number;
}

/** A message sent to a working turn, as each of its events repeats it. */
export interface QueuedMessageBody {
	turnId: string;
	messageId: string;
	text: string;
	displayText?: string;
	attachments?: WorkspaceChatAttachment[];
	focus?: WorkspaceChatFocus;
	authorId: string;
	authorKind: AuthorKind;
	/** The workspace app the person asked from. */
	fromAppId?: string;
}

export type WireEventBody =
	| { type: "app_draft.staged"; turnId: string; draft: StagedAppDraft }
	| {
			type: "turn.started";
			turnId: string;
			importedFrom?: import("@tedix/api-contract/schemas/chat-import").ChatImportProvider;
			retryOfTurnId?: string;
			continueOfTurnId?: string;
			text: string;
			displayText?: string;
			attachments?: WorkspaceChatAttachment[];
			focus?: WorkspaceChatFocus;
			authorId: string;
			authorKind: AuthorKind;
			/** The workspace app the person asked from. */
			fromAppId?: string;
			/** The tedi answering; null or absent for the workspace agent. */
			respondingTediId?: string | null;
			/** Why the workspace agent answers instead of the default tedi. */
			answererNote?: string;
			/**
			 * Set when the previous answerer handed this turn over: that tedi, or
			 * null for the workspace agent. `displayText` is the one-line note.
			 */
			handedFrom?: { tediId: string | null };
			/** The run this turn reports on; the run started it, not the person. */
			runReport?: import("./env").AgentRunRef;
			commandReport?: true;
			requestedModelId?: string;
			backgroundTask?: true;
	  }
	| ({
			/**
			 * A message sent while `turnId` was working. It waits for that turn's
			 * next model call; `message.read` or `message.returned` settles it, or
			 * a `turn.started` whose `turnId` is this `messageId`.
			 */
			type: "message.queued";
	  } & QueuedMessageBody)
	| ({
			type: "message.queue_updated";
			queuedAt: string;
			queuedSeq: number;
			next: boolean;
			editing?: boolean;
	  } & QueuedMessageBody)
	| { type: "message.queue_removed"; turnId: string; messageId: string }
	| ({
			/** The working turn read the message; it is part of `turnId` now. */
			type: "message.read";
	  } & QueuedMessageBody)
	| ({
			/** The turn was stopped first: no turn read the message. */
			type: "message.returned";
	  } & QueuedMessageBody)
	| {
			type: "agent_run.ended";
			turnId: string;
			text: string;
			workItemId?: string;
			title?: string;
	  }
	| { type: "reminder.posted"; turnId: string; text: string }
	/** A run started here asks the person a question; its card takes the answer. */
	| {
			type: "agent_run.question";
			turnId: string;
			workItemId: string;
			title: string;
			executor: string;
	  }
	| { type: "work.card"; turnId: string; card: ConversationWorkCard }
	| {
			type: "work.offer";
			turnId: string;
			offerId: string;
			draft: TrackWorkDraft;
	  }
	| { type: "turn.model"; turnId: string; model: string }
	| { type: "turn.usage"; turnId: string; usage: TurnUsage }
	| { type: "assistant.delta"; turnId: string; messageId: string; text: string }
	| {
			type: "assistant.done";
			turnId: string;
			messageId: string;
			text: string;
			usage?: TurnUsage;
			model?: string;
	  }
	| {
			type: "step.started";
			turnId: string;
			stepId: string;
			label: string;
			kind: "read" | "write" | "code" | "tool" | "think";
			tool?: string;
			input?: unknown;
	  }
	| {
			type: "step.finished";
			turnId: string;
			stepId: string;
			tool?: string;
			status: "ok" | "error";
			summary?: string;
			durationMs: number;
			/** What went wrong in plain words; see `stepFailure`. */
			error?: string;
			/** The error as recorded, for the step's detail only; never shown inline. */
			detail?: string;
			/** The start of what the step returned, as text; a few KB at most. */
			result?: string;
	  }
	| {
			/** Earlier messages of the conversation were summarised to fit the model. */
			type: "conversation.summarized";
			turnId: string;
	  }
	| {
			type: "approval.requested";
			/** Who sent the turn that asked. */
			requester?: { id: string; kind: AuthorKind };
			/** The tedi that applies the change, when a person addressed one. */
			actingTediId?: string;
			turnId: string;
			stepId: string;
			approvalId: string;
			title: string;
			reason: string;
			policy?: string;
			input?: unknown;
			target?: { id: string; title: string };
			/** The change applies at once; it is not waiting for anyone. */
			automatic?: true;
			/** The card may offer "Approve all like this in this turn". */
			approveAllInTurn?: true;
			canAlwaysAllowCommand?: true;
			/** Staged for this conversation, shown on its one review card. */
			staged?: StagedCard;
	  }
	| {
			/** More edits folded into a staged change: its card row updates in place. */
			type: "approval.restaged";
			approvalId: string;
			title: string;
			input?: unknown;
			staged: StagedCard;
	  }
	| {
			type: "approval.decided";
			approvalId: string;
			decision: "approve" | "deny";
			by: string;
			at: string;
			/** Recorded for a change that applied at once, not decided by hand. */
			automatic?: true;
			/** A staged change nobody decided in time; nothing was applied. */
			expired?: true;
			/** Rejected because the staged change it built on was rejected. */
			dependsOnRejected?: true;
	  }
	| {
			type: "approval.executed";
			approvalId: string;
			status: "applied" | "failed";
			error?: string;
			/** The file the write saved; revision 1 means it created the file. */
			output?: { outputId: string; revision: number };
			undoFileAction?: true;
			/** The app the write created. */
			app?: { appId: string; name: string };
	  }
	| {
			type: "schedule.registered";
			turnId: string;
			gadgetId: string;
			triggerId: string;
			name: string;
	  }
	| {
			/** A picture an app step returned, shown under the turn's answer. */
			type: "image.shown";
			turnId: string;
			imageId: string;
			mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
			/** Base64 bytes, checked against the type's file signature. */
			data: string;
	  }
	| {
			/** A saved workspace picture file, shown under the turn's answer. */
			type: "image.shown";
			turnId: string;
			imageId: string;
			file: { outputId: string; title: string };
	  }
	| {
			/** A live view for the turn's answer, rendered in the widget frame. */
			type: "view.shown";
			turnId: string;
			viewId: string;
			appSlug: string;
			resourceUri: string;
			title: string;
			toolResult: Record<string, unknown>;
	  }
	| {
			/**
			 * The agent suggests moving this chat to another workspace. A card
			 * shows the reason; nothing moves until the person confirms it. Only
			 * the destination's id travels in the history: each viewer resolves
			 * its name from the workspaces they can write to.
			 */
			type: "move.proposed";
			turnId: string;
			requestId: string;
			conversationId: string;
			targetWorkspaceId: string;
			reason: string;
	  }
	| {
			type: "connections.proposed";
			turnId: string;
			requestId: string;
			connections: string[];
			reason: string;
	  }
	| {
			/**
			 * The agent asked for an account a connected source needs. The chat
			 * shows a "Connect" card; nothing changed and nothing waits on it.
			 */
			type: "connection.requested";
			turnId: string;
			requestId: string;
			resourceId: string;
			resourceName: string;
			providerId: string;
			/** The service's display name. */
			service: string;
			/** Whose account is missing: the person's own, or the organization's. */
			connectionScope: "personal" | "organization";
			reason?: string;
			reconnect?: true;
			connectionInstanceId?: string;
	  }
	| {
			/**
			 * A guest tedi's tool call waits for a person's decision in Tedix's
			 * approvals. The chat links there, and approving runs that exact call once.
			 */
			type: "tedi_approval.requested";
			turnId: string;
			approvalId: string;
			tediId: string;
			tool: string;
			description: string;
			url: string | null;
	  }
	| {
			type: "turn.retrying";
			turnId: string;
	  }
	| {
			/**
			 * With Tedix credits off the turn is answered on the sender's own
			 * computer: `waiting` until it picks the turn up, then `answering`.
			 */
			type: "turn.runner";
			turnId: string;
			machine: string;
			state: "waiting" | "answering";
	  }
	| {
			type: "turn.finished";
			turnId: string;
			status: "done" | "error" | "cancelled" | "waiting";
			/** Last displayed delta when the person pressed Stop; 0 before any text. */
			replyThroughSeq?: number;
			approvalUrl?: string;
			/** Why the reply stopped, in one plain sentence; see `turnFailure`. */
			error?: string;
			errorKind?: TurnErrorKind;
			durationMs: number;
	  }
	| {
			type: "conversation.updated";
			conversationId: string;
			title?: string;
			archivedAt?: string | null;
			pinnedAt?: string | null;
			/** The conversation's recipient; null for the workspace agent. */
			tediId?: string | null;
	  };

export type WireEvent = WireEventBase & WireEventBody;

/** What kind of failure stopped a reply; the chat names it in plain words. */
export type TurnErrorKind =
	| "interrupted"
	| "no_answer"
	| "service"
	| "model_unavailable"
	| "model_busy"
	| "timeout"
	| "other";

/** A person's approval mode in this workspace and the loosest they may pick. */
export interface ApprovalModeState {
	mode: ApprovalMode;
	highest: ApprovalMode;
}

/** Frames without a seq: not in the ledger. */
export type BrowserViewFrame = {
	type: "browser.view";
	conversationId: string;
	turnId: string;
	view:
		| import("@tedix/api-contract/schemas/tedi-guest-turn").GuestBrowserView
		| null;
};

export type WireControlFrame =
	| BrowserViewFrame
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
			models?: Array<{ id: string; label: string }>;
			/** The whole workspace, archived conversations included, up to `cursor`. */
			usage?: UsageTotals;
			/** The person's approval mode in the subscribed conversation. */
			approvalMode?: ApprovalModeState & { conversationId: string };
			commandRules?: WorkspaceCommandRule[];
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
				reason: "failed" | "decided_otherwise";
				error?: string;
			};
	  }
	| { type: "pong" }
	| { type: "error"; code: string; message: string; clientTurnId?: string };

type QueuedMessageChange = { messageId: string } & (
	| { action: "edit" | "save_edit"; text: string }
	| { action: "remove" | "send_next" | "begin_edit" | "cancel_edit" }
);

export type ClientFrame =
	| { type: "subscribe"; conversationId: string | null; cursor: number | null }
	| {
			type: "send_turn";
			clientTurnId: string;
			retryOfTurnId?: string;
			continueOfTurnId?: string;
			conversationId: string | null;
			text: string;
			tediId?: string;
			/** The person chose the workspace agent: no default tedi answers. */
			answerer?: "agent";
			modelId?: string;
			attachments?: WorkspaceChatAttachmentInput[];
			focus?: WorkspaceChatFocus;
			backgroundTask?: StartWorkspaceRun;
			/** The workspace app the person asked from. */
			fromAppId?: string;
	  }
	| {
			type: "decide_approval";
			approvalId: string;
			decision: "approve" | "deny";
			note?: string;
			/** Echoed in the `approvals.decided` answer. */
			runId?: string;
			/** Also approve what the same turn asks for of the same kind. */
			likeThis?: true;
			alwaysAllow?: true;
	  }
	| {
			/**
			 * Decide several approvals one at a time in the order given, from any
			 * conversation; each conversation continues with one turn.
			 */
			type: "decide_approvals";
			approvalIds: string[];
			decision: "approve" | "deny";
			/** Echoed in the `approvals.decided` answer. */
			runId?: string;
	  }
	| {
			type: "track_work";
			conversationId: string;
			offerId: string;
			doneWhen: string;
			/** The project the person picked on the offer card. */
			projectId?: string;
	  }
	| { type: "cancel_turn"; turnId: string; replyThroughSeq?: number }
	| (QueuedMessageChange & {
			type: "change_queued_message";
			conversationId: string;
	  })
	| { type: "rename_conversation"; conversationId: string; title: string }
	| {
			/** `archived: false` puts the conversation back in the list. */
			type: "archive_conversation";
			conversationId: string;
			archived: boolean;
	  }
	| { type: "delete_conversation"; conversationId: string }
	| {
			type: "read_ledger";
			conversationId: string;
			before: number | null;
			limit?: number;
	  }
	| { type: "set_approval_mode"; conversationId: string; mode: ApprovalMode }
	| { type: "read_staged"; approvalId: string; requestId?: string }
	| { type: "remove_command_rule"; ruleId: string }
	| { type: "ping" };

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
}
