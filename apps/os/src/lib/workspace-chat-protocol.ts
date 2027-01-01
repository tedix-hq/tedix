/**
 * Wire format between the browser and a workspace object's chat lane.
 *
 * The browser opens `wss://<os-host>/workspace/{workspaceId}/chat`. The OS
 * Worker authenticates the cookie and hands the upgrade to the workspace
 * object, which replays its ledger from the client's cursor and then streams
 * live. Every event the object emits carries an object-wide `seq`; the client
 * keeps the highest seq it has folded and resubscribes with it, so a dropped
 * socket costs nothing but the gap.
 *
 * The same event objects come back from the object's ledger for history, so one
 * reducer (`workspace-chat-turn-events.ts`) builds both the replay and the live view.
 *
 * Agreed with the workspace-object session on Work Item d6de51a5; change both
 * ends together.
 */

import type { RunChanges } from "@tedix/api-contract/utils/run-changes";
import type {
	WorkspaceChatPin,
	WorkspaceChatPinChange,
} from "@tedix/api-contract/schemas/workspace-chat-pins";
import type { FolderChange } from "@tedix/api-contract/schemas/local-folder";
import type {
	ChatPart,
	ChatPartStatus,
} from "@tedix/api-contract/schemas/workspace-chat-part";
import type { ChatQuestion } from "@tedix/api-contract/schemas/work-attempt-steps";
import type {
	ModelReasoningEffort,
	WorkspaceChatModelChoice,
} from "@tedix/api-contract/schemas/model-catalog";
import type {
	WorkspaceChatPersonState,
	WorkspaceChatStateChange,
} from "@tedix/api-contract/schemas/workspace-chat-state";
import type {
	WorkspaceChatGoal,
	WorkspaceChatGoalEnd,
} from "@tedix/api-contract/schemas/workspace-chat-commands";
import type {
	ChatImportPartLink,
	ChatImportProvider,
	ChatImportSender,
} from "@tedix/api-contract/schemas/chat-import";
import type { OwnKeyFallback } from "@tedix/api-contract/schemas/model-fallback";
import type { WorkspaceChatMemoryReceipt } from "@tedix/api-contract/schemas/memory-revision";
import type { GuestBrowserView } from "@tedix/api-contract/schemas/tedi-guest-turn";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import type { StagedAppDraft } from "@tedix/api-contract/schemas/workspace-app-draft";
import type {
	WorkspaceChatChange,
	WorkspaceChatOutputChange,
} from "@tedix/api-contract/schemas/workspace-chat-change";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type {
	WorkspaceChatAttachment,
	WorkspaceChatAttachmentInput,
} from "@tedix/api-contract/schemas/workspace-files";
import type { WorkspaceCommandRule } from "@tedix/api-contract/schemas/workspace-machine";
import type {
	ConversationWorkCard,
	StartWorkspaceRun,
	TrackWorkDraft,
	WorkNoticeLink,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import type {
	StagedOutputPreview,
	WorkspaceChatStagedCard,
} from "./workspace-chat-staged";

export type ApprovalDecision = "approve" | "deny";
export type StepKind = "read" | "write" | "code" | "tool" | "think";
export type TurnStatus = "done" | "error" | "cancelled" | "waiting";
/** What kind of failure stopped a reply, as the workspace object sorted it. */
export type TurnErrorKind =
	| "step_ceiling"
	| "interrupted"
	| "no_answer"
	| "service"
	| "model_unavailable"
	| "model_busy"
	| "timeout"
	| "other";

export type WorkspaceChatClientMessage =
	| {
			type: "subscribe";
			conversationId: string | null;
			/** Highest seq already folded; null asks for the recent history. */
			cursor: number | null;
	  }
	| {
			type: "send_turn";
			sideChatParentId?: string;
			clientTurnId: string;
			retryOfTurnId?: string;
			continueOfTurnId?: string;
			/** With no `conversationId`: the id a new chat takes, or the chat that has it. */
			newConversationId?: string;
			initialApprovalMode?: ApprovalMode;
			/** With no `conversationId`: the new chat reads and keeps no memory. */
			withoutMemory?: true;
			resumeWorkItemId?: string;
			resumeReadOfTurnId?: string;
			conversationId: string | null;
			text: string;
			tediId?: string;
			/** The person chose the workspace agent: no default tedi answers. */
			answerer?: "agent";
			modelId?: string;
			/** This page shows the model as running on the person's own AI. */
			ownModel?: true;
			reasoningEffort?: ModelReasoningEffort;
			/** Wait for the next turn instead of joining the working one. */
			delivery?: "queue";
			attachments?: WorkspaceChatAttachmentInput[];
			focus?: WorkspaceChatFocus;
			backgroundTask?: StartWorkspaceRun;
			/** The workspace app the person asked from; shown under their message. */
			fromAppId?: string;
			/** The sender's time zone, for the times they name. */
			timeZone?: string;
	  }
	| {
			type: "decide_approval";
			approvalId: string;
			decision: ApprovalDecision;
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
			decision: ApprovalDecision;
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
	| {
			type: "select_investigation_offer";
			conversationId: string;
			offerId: string;
	  }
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
			type: "rewind_conversation" | "fork_conversation";
			conversationId: string;
			turnId: string;
			requestId: string;
	  }
	| {
			type: "set_chat_state";
			conversationId: string;
			change: WorkspaceChatStateChange;
	  }
	| {
			type: "read_ledger";
			conversationId: string;
			/** Return events with seq below this one. */
			before: number;
			limit: number;
	  }
	| { type: "set_approval_mode"; conversationId: string; mode: ApprovalMode }
	| { type: "fork_chat"; conversationId: string; requestId: string }
	| {
			type: "set_message_pin";
			conversationId: string;
			pin: WorkspaceChatPinChange;
	  }
	| { type: "read_staged"; approvalId: string; requestId?: string }
	| { type: "remove_command_rule"; ruleId: string }
	| { type: "ping" };

/** The person's approval mode in this chat and the loosest the workspace allows. */
export type ApprovalModeState = {
	mode: ApprovalMode;
	highest: ApprovalMode;
	backgroundMode?: ApprovalMode;
};

type WorkspaceChatAuthorIdentity = {
	id: string;
	kind: "person" | "tedi";
};

/** A request waiting for a person, as its `approval.requested` event told it. */
export type WaitingApprovalSummary = {
	requester?: WorkspaceChatAuthorIdentity;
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
};

export type ConversationSummary = {
	id: string;
	title: string | null;
	updatedAt: string;
	lastTurnAt: string | null;
	/**
	 * Added by a new name for a chat the newest page does not hold, so it is
	 * not where older pages continue from.
	 */
	olderThanPage?: boolean;
	/** A turn in this conversation is still working. */
	running?: boolean;
	/** How many changes in this conversation wait for a decision. */
	pendingApprovals?: number;
	/** Set while the conversation is archived. */
	archivedAt?: string;
	/** The reader's own state, laid over the row by the lists that show it. */
	settledAt?: string;
	snoozedUntil?: string;
	unreadAt?: string;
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
	tediId?: string | null;
};

/** What finished replies have used so far, summed from their `assistant.done` usage. */
export type UsageTotals = {
	inputTokens: number;
	outputTokens: number;
	/** Sum of the priced replies, in US dollars; absent when none has a price. */
	costUsd?: number;
	/** Replies with usage but no price, so `costUsd` covers only part of it. */
	unpricedReplies?: number;
};

export type TurnUsage = {
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens?: number;
	partial?: boolean;
	/** Governed-rate price of the finished turn, in US dollars. */
	costUsd?: number;
	/** Why the finished turn has no price. */
	costUnavailable?: string;
};

type Stamped = {
	seq: number;
	at: string;
	conversationId: string;
};

/** A message sent while a turn was working, as each of its events repeats it. */
type QueuedMessage = Stamped & {
	/** The working turn it was sent to, then the turn that read it. */
	turnId: string;
	messageId: string;
	text: string;
	displayText?: string;
	attachments?: WorkspaceChatAttachment[];
	focus?: WorkspaceChatFocus;
	authorId: string;
	authorKind: "person" | "tedi";
	delivery?: "queue";
};

export type QueuedMessageChange = { messageId: string } & (
	| { action: "edit" | "save_edit"; text: string }
	| {
			action:
				| "remove"
				| "move_next"
				| "send_next"
				| "begin_edit"
				| "cancel_edit";
	  }
);

/** Events the object writes to its ledger; each one carries a `seq`. */
export type WorkspaceChatLedgerEvent =
	| (Stamped & {
			type: "app_draft.staged";
			turnId: string;
			draft: StagedAppDraft;
	  })
	/**
	 * Sent while `turnId` was working: it waits for that turn's next step.
	 * `message.read`, `message.returned` or a `turn.started` whose `turnId` is
	 * this `messageId` settles it.
	 */
	| (QueuedMessage & { type: "message.queued" })
	| (QueuedMessage & {
			type: "message.queue_updated";
			queuedAt: string;
			queuedSeq: number;
			next: boolean;
			editing?: boolean;
	  })
	| (Stamped & {
			type: "message.queue_removed";
			turnId: string;
			messageId: string;
	  })
	/** The working turn read it. */
	| (QueuedMessage & { type: "message.read" })
	/** The turn was stopped first; no turn read it. */
	| (QueuedMessage & { type: "message.returned" })
	| (Stamped & {
			type: "turn.started";
			turnId: string;
			importedFrom?: ChatImportProvider;
			/** Another agent, not a person, sent this imported prompt. */
			importedSender?: ChatImportSender;
			importedSideChat?: true;
			sideChatParentId?: string;
			/** On the first message of one part of a long imported conversation. */
			importPart?: ChatImportPartLink;
			/** On the last message of a part, when another part follows. */
			importNextPart?: { workspaceId: string; conversationId: string };
			retryOfTurnId?: string;
			displayText?: string;
			attachments?: WorkspaceChatAttachment[];
			focus?: WorkspaceChatFocus;
			text: string;
			goalClear?: true;
			respondingTediId?: string | null;
			/** Why the workspace agent answers instead of the default tedi. */
			answererNote?: string;
			/** The previous answerer handed this turn over; null for the workspace agent. */
			handedFrom?: { tediId: string | null };
			/** The run this turn reports on; the run started it, not the person. */
			runReport?: { workItemId: string; title: string };
			commandReport?: true;
			/** The person started a background task; no chat recipient answered. */
			backgroundTask?: true;
			resumedWork?: true;
			resumeReadOfTurnId?: string;
			authorId: string;
			authorKind: "person" | "tedi";
			/** The workspace app the person asked from. */
			fromAppId?: string;
			/** Sent from outside the chat screen, by the person or their agent. */
			asked?: "person" | "agent";
			/** The model id the message asked for; absent when it named none. */
			requestedModelId?: string;
			/** It ran on the person's or organization's own AI, not on Tedix credits. */
			ownModel?: true;
			reasoningEffort?: ModelReasoningEffort;
	  })
	| (Stamped & { type: "turn.model"; turnId: string; model: string })
	| (Stamped & {
			/** The reply moved from the organization's own key to Tedix credits. */
			type: "turn.own_key_fallback";
			turnId: string;
			fallback: OwnKeyFallback;
	  })
	| (Stamped & { type: "turn.usage"; turnId: string; usage: TurnUsage })
	| (Stamped & {
			type: "assistant.delta";
			turnId: string;
			messageId: string;
			text: string;
	  })
	| (Stamped & {
			type: "assistant.done";
			turnId: string;
			messageId: string;
			text: string;
			usage?: TurnUsage;
			model?: string;
			memoryReceipt?: WorkspaceChatMemoryReceipt;
	  })
	| (Stamped & {
			type: "agent_run.ended";
			workItemId?: string;
			title?: string;
			turnId: string;
			text: string;
			/** Release and run facts, shown in a closed section. */
			details?: string[];
			/** The tedi whose part of a message this answers, in Markdown. */
			tediId?: string;
	  })
	/** A tedi's part of this turn's message, as it stands now. */
	| (Stamped & {
			type: "chat_part.updated";
			turnId: string;
			part: ChatPart;
			status: ChatPartStatus;
			step?: string;
	  })
	| (Stamped & {
			type: "reminder.posted";
			turnId: string;
			text: string;
			links?: WorkNoticeLink[];
			details?: string[];
			/** The item a one-time Work notice is about; plain reminders have none. */
			workItemId?: string;
	  })
	| (Stamped & {
			type: "work.card";
			turnId: string;
			card: ConversationWorkCard;
	  })
	| (Stamped & {
			type: "work.offer";
			turnId: string;
			offerId: string;
			draft: TrackWorkDraft;
	  })
	/** A background investigation did not start; nothing was queued. */
	| (Stamped & {
			type: "investigation.blocked";
			turnId: string;
			reasonCode: string;
			reason: string;
			offer?: { offerId: string; machine: string; workspace?: string };
	  })
	| (Stamped & {
			type: "investigation.offer_selected";
			turnId: string;
			offerId: string;
			status: "started" | "refused";
			message?: string;
	  })
	/** A run started here asks the person a question; its card takes the answer. */
	| (Stamped & {
			type: "agent_run.question";
			turnId: string;
			workItemId: string;
			title: string;
			executor: string;
	  })
	| (Stamped & {
			/** The agent asks the person; their next message is the answer. */
			type: "question.asked";
			turnId: string;
			question: ChatQuestion;
	  })
	| (Stamped & {
			type: "step.started";
			turnId: string;
			stepId: string;
			label: string;
			kind: StepKind;
			tool?: string;
			/** The name of the one file this step reads or changes. */
			file?: string;
			input?: unknown;
	  })
	| (Stamped & {
			type: "step.finished";
			turnId: string;
			stepId: string;
			tool?: string;
			/** The file's name, when only the result could tell it. */
			file?: string;
			status: "ok" | "error" | "unknown";
			summary?: string;
			durationMs: number;
			/** What went wrong in plain words. */
			error?: string;
			/** The error as recorded; shown only behind the step's raw output. */
			detail?: string;
			/** The start of what the step returned, as text; a few KB at most. */
			result?: string;
	  })
	| (Stamped & {
			/** "Edit from here": these turns left the chat. */
			type: "conversation.rewound";
			turnIds: string[];
	  })
	| (Stamped & {
			type: "conversation.forked";
			turnId: string;
			sourceConversationId: string;
			sourceTitle: string;
	  })
	| (Stamped & {
			/** Earlier messages of the conversation were summarised to fit the model. */
			type: "conversation.summarized";
			turnId: string;
	  })
	| (Stamped & {
			/** `/clear`: the agent starts fresh; messages above stay visible. */
			type: "conversation.cleared";
			turnId: string;
	  })
	| (Stamped & {
			/** The chat's goal as it now stands; null once it has ended. */
			type: "goal.updated";
			turnId: string;
			goal: WorkspaceChatGoal | null;
			ended?: WorkspaceChatGoalEnd;
			reason?: string;
	  })
	| (Stamped & {
			type: "approval.requested";
			/** Who sent the turn that asked. */
			requester?: WorkspaceChatAuthorIdentity;
			/** The tedi that applies the change, when a person addressed one. */
			actingTediId?: string;
			turnId: string;
			stepId: string;
			approvalId: string;
			title: string;
			reason: string;
			reviewExplanation?: string;
			policy?: string;
			input?: unknown;
			target?: { id: string; title: string };
			/** The change applies at once; it is not waiting for anyone. */
			automatic?: true;
			/** The card may offer "Approve all like this in this turn". */
			approveAllInTurn?: true;
			canAlwaysAllowCommand?: true;
			/** Staged for this conversation; shown on its one review card. */
			staged?: WorkspaceChatStagedCard;
	  })
	| (Stamped & {
			/** More edits folded into a staged change; its row updates in place. */
			type: "approval.restaged";
			approvalId: string;
			turnId?: string;
			stepId?: string;
			title: string;
			input?: unknown;
			staged: WorkspaceChatStagedCard;
	  })
	| (Stamped & {
			type: "approval.decided";
			turnId?: string;
			approvalId: string;
			decision: ApprovalDecision;
			by: string;
			/** The change applied at once; nobody decided it by hand. */
			automatic?: true;
			/** A staged change nobody decided in time; nothing was applied. */
			expired?: true;
			/** The person stopped the reply that asked. */
			withdrawn?: true;
			/** Rejected because the staged change it built on was rejected. */
			dependsOnRejected?: true;
	  })
	| (Stamped & {
			type: "approval.executed";
			approvalId: string;
			status: "applied" | "failed" | "unknown";
			error?: string;
			/** The file the write saved; revision 1 means it created the file. */
			output?: WorkspaceChatOutputChange;
			undoFileAction?: true;
			/** The file of the chosen folder the change saved. */
			folderChange?: FolderChange;
			/** The app the write created. */
			app?: { appId: string; name: string };
			change?: WorkspaceChatChange;
	  })
	| (Stamped & {
			/** A person took back changes of one reply. */
			type: "changes.undone";
			turnId: string;
			changeIds: string[];
	  })
	| (Stamped & {
			type: "schedule.registered";
			turnId: string;
			gadgetId: string;
			triggerId: string;
			name: string;
	  })
	| (Stamped & {
			/** A picture an app step returned, shown under the answer. */
			type: "image.shown";
			turnId: string;
			imageId: string;
			mimeType?: string;
			/** Base64 bytes. */
			data?: string;
			/** A saved workspace picture file, shown instead of inline bytes. */
			file?: { outputId: string; title: string };
	  })
	| (Stamped & {
			/** A live view for the answer, rendered in the sandboxed widget frame. */
			type: "view.shown";
			turnId: string;
			viewId: string;
			appSlug: string;
			resourceUri: string;
			title: string;
			toolResult: Record<string, unknown>;
	  })
	| (Stamped & {
			/**
			 * The agent suggests moving this chat to another workspace. Shown as a
			 * card with its reason; nothing moves until the person confirms.
			 */
			type: "move.proposed";
			turnId: string;
			requestId: string;
			conversationId: string;
			targetWorkspaceId: string;
			reason: string;
	  })
	| (Stamped & {
			/** The same for another of the person's chats, which the card names. */
			type: "other_chat_move.proposed";
			turnId: string;
			requestId: string;
			conversationId: string;
			chat: { id: string; title: string | null; workspaceId: string };
			targetWorkspaceId: string;
			reason: string;
	  })
	| (Stamped & {
			type: "connections.proposed";
			turnId: string;
			requestId: string;
			connections: string[];
			reason: string;
	  })
	| (Stamped & {
			/**
			 * The agent asked for an account a connected source needs. Shown as a
			 * "Connect" card; nothing changed and nothing waits on it.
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
			resumeRead?: true;
			connectionInstanceId?: string;
	  })
	| (Stamped & {
			/**
			 * A tedi's tool call waits for a person's decision in Tedix's
			 * approvals. Shown as a card that links there; the chat does not
			 * decide it, and the result does not come back into the chat.
			 */
			type: "tedi_approval.requested";
			turnId: string;
			approvalId: string;
			tediId: string;
			tool: string;
			description: string;
			url: string | null;
	  })
	| (Stamped & {
			type: "turn.retrying";
			turnId: string;
	  })
	| (Stamped & {
			/**
			 * The model call was cut off and is made again. The reply text this
			 * turn showed between `afterSeq` and this event no longer counts.
			 */
			type: "reply.restarted";
			turnId: string;
			afterSeq: number;
	  })
	| (Stamped & {
			/** Tedix credits are off: the sender's own computer answers this turn. */
			type: "turn.runner";
			turnId: string;
			machine: string;
			state: "waiting" | "answering" | "away";
	  })
	| (Stamped & {
			type: "turn.finished";
			turnId: string;
			status: TurnStatus;
			/** Last displayed delta when the person pressed Stop; 0 before any text. */
			replyThroughSeq?: number;
			approvalUrl?: string;
			/** Why the reply stopped, in one plain sentence when `errorKind` is set. */
			error?: string;
			errorKind?: TurnErrorKind;
			durationMs: number;
			runChanges?: RunChanges;
	  })
	| (Stamped & {
			type: "conversation.updated";
			title?: string | null;
			archivedAt?: string | null;
			pinnedAt?: string | null;
			importedSideChat?: true;
			sideChatParentId?: string;
			withoutMemory?: true;
			/** Set when the change is not activity: where the chat stays in lists. */
			updatedAt?: string;
			lastTurnAt?: string | null;
			/** The conversation's recipient; null for the workspace agent. */
			tediId?: string | null;
	  });

/** Control frames: not in the ledger, no `seq`. */
export type ChatBrowserViewFrame = {
	type: "browser.view";
	conversationId: string;
	turnId: string;
	view: GuestBrowserView | null;
};

export type WorkspaceChatControlMessage =
	| ChatBrowserViewFrame
	| { type: "browser.presentation"; conversationId: string; revision: string }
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
			waiting: WaitingApprovalSummary[];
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
			 * `authorId` matches is the reader's own.
			 */
			viewerId?: string;
	  }
	| ({
			/** The answer to `set_approval_mode`. */
			type: "approval_mode";
			conversationId: string;
	  } & ApprovalModeState)
	| { type: "command_rules"; rules: WorkspaceCommandRule[] }
	| { type: "chat_states"; states: WorkspaceChatPersonState[] }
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
			/** A conversation and everything in it is gone; every open chat gets it. */
			type: "conversation.deleted";
			conversationId: string;
			/** The ledger position `usage` is counted up to. */
			cursor: number;
			/** The workspace's usage without the deleted conversation. */
			usage?: UsageTotals;
	  }
	| { type: "caught_up"; conversationId: string | null }
	| {
			/** The replay stopped at `cursor`; subscribe again from it for the rest. */
			type: "replay.more";
			cursor: number;
			conversationId: string | null;
	  }
	| {
			type: "turn.accepted";
			clientTurnId: string;
			turnId: string;
			conversationId: string;
	  }
	| {
			type: "ledger.page";
			conversationId: string;
			events: WorkspaceChatLedgerEvent[];
			/** Older events exist below the first one returned. */
			hasMore: boolean;
	  }
	| {
			/**
			 * The answer to `decide_approval` and `decide_approvals`, sent to the
			 * socket that decided: how far the run got and why it stopped.
			 */
			type: "approvals.decided";
			runId?: string;
			decision: ApprovalDecision;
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
	| {
			type: "staged.output";
			approvalId: string;
			requestId?: string;
			preview: StagedOutputPreview | null;
	  }
	| {
			type: "next_message.suggested";
			conversationId: string;
			turnId: string;
			text: string;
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

export type WorkspaceChatServerMessage =
	| WorkspaceChatLedgerEvent
	| WorkspaceChatControlMessage;
