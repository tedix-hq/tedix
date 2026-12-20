import type { ChatImportProvider } from "@tedix/api-contract/schemas/chat-import";
import type { StagedAppDraft } from "@tedix/api-contract/schemas/workspace-app-draft";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type { WorkspaceChatAttachment } from "@tedix/api-contract/schemas/workspace-files";
import type {
	ConversationWorkCard,
	TrackWorkDraft,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import type { AgentRunRef } from "./env";
import type { InvestigationBlockCode } from "./machine";

/** Sequenced chat events shared by ledger replay and the live view. */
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
			memberChat?: true;
			turnId: string;
			importedFrom?: ChatImportProvider;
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
			runReport?: AgentRunRef;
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
