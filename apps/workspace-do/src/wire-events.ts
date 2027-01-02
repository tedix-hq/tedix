import type { RunChanges } from "@tedix/api-contract/utils/run-changes";
import type {
	ChatPart,
	ChatPartStatus,
} from "@tedix/api-contract/schemas/workspace-chat-part";
import type { FolderChange } from "@tedix/api-contract/schemas/local-folder";
import type { ModelReasoningEffort } from "@tedix/api-contract/schemas/model-catalog";
import type {
	ChatImportPartLink,
	ChatImportProvider,
	ChatImportSender,
} from "@tedix/api-contract/schemas/chat-import";
import type { OwnKeyFallback } from "@tedix/api-contract/schemas/model-fallback";
import type { WorkspaceChatMemoryReceipt } from "@tedix/api-contract/schemas/memory-revision";
import type { StagedAppDraft } from "@tedix/api-contract/schemas/workspace-app-draft";
import type {
	WorkspaceChatChange,
	WorkspaceChatOutputChange,
} from "@tedix/api-contract/schemas/workspace-chat-change";
import type {
	WorkspaceChatGoal,
	WorkspaceChatGoalEnd,
} from "@tedix/api-contract/schemas/workspace-chat-commands";
import type { ChatQuestion } from "@tedix/api-contract/schemas/work-attempt-steps";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type { WorkspaceChatAttachment } from "@tedix/api-contract/schemas/workspace-files";
import type {
	ConversationWorkCard,
	TrackWorkDraft,
	WorkNoticeLink,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import type { AgentRunRef } from "./env";
import type { InvestigationBlockCode } from "./machine";
import type {
	AuthorKind,
	QueuedMessageBody,
	StagedCard,
	TurnUsage,
	WireEventBase,
} from "./wire-event-types";

export type {
	AuthorKind,
	QueuedMessageBody,
	StagedCard,
	TurnUsage,
	UsageTotals,
	WireEventBase,
} from "./wire-event-types";

export type WireEventBody =
	/** "Edit from here": these turns left the chat and the model's history. */
	| {
			type: "conversation.rewound";
			conversationId: string;
			turnIds: string[];
			/** A removed or earlier turn read data available only in private chat. */
			personalRead?: true;
			sideChatParentId?: string;
	  }
	/** Where a "Fork from here" chat left its source; on its last copied turn. */
	| {
			type: "conversation.forked";
			turnId: string;
			sourceConversationId: string;
			sourceTitle: string;
			personalRead?: true;
	  }
	| { type: "app_draft.staged"; turnId: string; draft: StagedAppDraft }
	| {
			type: "turn.started";
			memberChat?: true;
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
			continueOfTurnId?: string;
			resumedWork?: true;
			resumeReadOfTurnId?: string;
			text: string;
			goalClear?: true;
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
			/** A schedule or the API runs this turn for this person, who did not write it. */
			scheduledFor?: string;
			personCreatedSchedule?: true;
			/** The run this turn reports on; the run started it, not the person. */
			runReport?: AgentRunRef;
			commandReport?: true;
			checkoutContinuation?: true;
			requestedModelId?: string;
			/** It ran on the person's or organization's own AI, not on Tedix credits. */
			ownModel?: true;
			reasoningEffort?: ModelReasoningEffort;
			backgroundTask?: true;
			/**
			 * Sent with `tedix ask`, the MCP ask tool or the command line, by the
			 * person or by a coding agent they signed in. A run outside this
			 * workspace answers it.
			 */
			asked?: "person" | "agent";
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
			details?: string[];
			workItemId?: string;
			title?: string;
			/** The tedi whose part of a message this answers; its words, in Markdown. */
			tediId?: string;
			/** The tedi read the sender's own personal account for it. */
			personalRead?: true;
	  }
	/** A tedi's part of this turn's message, as it stands now. */
	| {
			type: "chat_part.updated";
			turnId: string;
			part: ChatPart;
			status: ChatPartStatus;
			/** The step it works on. */
			step?: string;
	  }
	| {
			type: "reminder.posted";
			turnId: string;
			text: string;
			scheduleId?: string;
			links?: WorkNoticeLink[];
			details?: string[];
			workItemId?: string;
	  }
	/** A run started here asks the person a question; its card takes the answer. */
	| {
			type: "agent_run.question";
			turnId: string;
			workItemId: string;
			title: string;
			executor: string;
	  }
	/** The agent asks the person; the person's next message is the answer. */
	| { type: "question.asked"; turnId: string; question: ChatQuestion }
	| { type: "work.card"; turnId: string; card: ConversationWorkCard }
	| {
			type: "work.offer";
			turnId: string;
			offerId: string;
			draft: TrackWorkDraft;
	  }
	/** A background investigation did not start; nothing was queued. */
	| {
			type: "investigation.blocked";
			turnId: string;
			reasonCode: InvestigationBlockCode;
			reason: string;
			/** A read-only file search the person may choose, already authorized. */
			offer?: { offerId: string; machine: string; workspace?: string };
	  }
	| {
			type: "investigation.offer_selected";
			turnId: string;
			offerId: string;
			status: "started" | "refused";
			message?: string;
	  }
	| { type: "turn.model"; turnId: string; model: string }
	| {
			/** The reply moved from the organization's own key to Tedix credits. */
			type: "turn.own_key_fallback";
			turnId: string;
			fallback: OwnKeyFallback;
	  }
	| { type: "turn.usage"; turnId: string; usage: TurnUsage }
	| { type: "assistant.delta"; turnId: string; messageId: string; text: string }
	| {
			type: "assistant.done";
			turnId: string;
			messageId: string;
			text: string;
			usage?: TurnUsage;
			model?: string;
			memoryReceipt?: WorkspaceChatMemoryReceipt;
	  }
	| {
			type: "step.started";
			turnId: string;
			stepId: string;
			label: string;
			kind: "read" | "write" | "code" | "tool" | "think";
			tool?: string;
			/** The name of the one file this step reads or changes. */
			file?: string;
			input?: unknown;
	  }
	| {
			type: "step.finished";
			turnId: string;
			stepId: string;
			tool?: string;
			/** The file's name, when only the result could tell it. */
			file?: string;
			status: "ok" | "error" | "unknown";
			summary?: string;
			durationMs: number;
			/** What went wrong in plain words; see `stepFailure`. */
			error?: string;
			/** The error as recorded, for the step's detail only; never shown inline. */
			detail?: string;
			/** The start of what the step returned, as text; a few KB at most. */
			result?: string;
			/** The step read data available only in the sender's private chat. */
			personalRead?: true;
	  }
	| {
			/** `/clear`: the agent starts fresh; messages above stay visible. */
			type: "conversation.cleared";
			turnId: string;
	  }
	| {
			/** The chat's goal as it now stands; null once it has ended. */
			type: "goal.updated";
			turnId: string;
			goal: WorkspaceChatGoal | null;
			ended?: WorkspaceChatGoalEnd;
			/** With `failed`: the reply's own failure in plain words. */
			reason?: string;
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
			reviewExplanation?: string;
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
			/** Where the newest edit was made; absent on events saved before. */
			turnId?: string;
			stepId?: string;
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
			/** The person stopped the reply that asked. */
			withdrawn?: true;
			/** Rejected because the staged change it built on was rejected. */
			dependsOnRejected?: true;
	  }
	| {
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
	  }
	| {
			/** A person took back changes of one reply. */
			type: "changes.undone";
			turnId: string;
			changeIds: string[];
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
			/**
			 * The agent suggests moving another of the person's chats. Its own
			 * type, so a client that only knows `move.proposed` shows no card
			 * instead of one that names the wrong chat.
			 */
			type: "other_chat_move.proposed";
			turnId: string;
			requestId: string;
			conversationId: string;
			chat: { id: string; title: string | null; workspaceId: string };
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
			resumeRead?: true;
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
			 * The model call was cut off and is made again. The reply text this
			 * turn showed between `afterSeq` and this event no longer counts.
			 */
			type: "reply.restarted";
			turnId: string;
			afterSeq: number;
	  }
	| {
			/**
			 * With Tedix credits off the turn is answered on the sender's own
			 * computer: `waiting` until it picks the turn up, then `answering`.
			 */
			type: "turn.runner";
			turnId: string;
			machine: string;
			state: "waiting" | "answering" | "away";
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
			/** A finished scheduled task run, compared with the last successful one. */
			runChanges?: RunChanges;
	  }
	| {
			type: "conversation.updated";
			conversationId: string;
			title?: string;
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
	  };

export type WireEvent = WireEventBase & WireEventBody;

/** What kind of failure stopped a reply; the chat names it in plain words. */
export type TurnErrorKind =
	| "step_ceiling"
	| "interrupted"
	| "no_answer"
	| "service"
	| "model_unavailable"
	| "model_busy"
	| "timeout"
	| "other";
