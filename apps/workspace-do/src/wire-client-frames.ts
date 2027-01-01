import type { WorkspaceChatPinChange } from "@tedix/api-contract/schemas/workspace-chat-pins";
import type { WorkspaceChatStateChange } from "@tedix/api-contract/schemas/workspace-chat-state";
import type { ModelReasoningEffort } from "@tedix/api-contract/schemas/model-catalog";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type { WorkspaceChatAttachmentInput } from "@tedix/api-contract/schemas/workspace-files";
import type { StartWorkspaceRun } from "@tedix/api-contract/schemas/workspace-work-chat";

type QueuedMessageChange = { messageId: string } & (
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

export type ClientFrame =
	| { type: "subscribe"; conversationId: string | null; cursor: number | null }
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
			/** The page showed this model as running on the sender's own AI. */
			ownModel?: true;
			reasoningEffort?: ModelReasoningEffort;
			delivery?: "queue";
			attachments?: WorkspaceChatAttachmentInput[];
			focus?: WorkspaceChatFocus;
			backgroundTask?: StartWorkspaceRun;
			/** The workspace app the person asked from. */
			fromAppId?: string;
			/** The sender's time zone, for the times they name. */
			timeZone?: string;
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
	| {
			/** Run the read-only file search a blocked investigation offered, once. */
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
	/** `/fork`: a new conversation with this one through its last reply. */
	| { type: "fork_chat"; conversationId: string; requestId: string }
	| {
			/** "Edit from here" or "Fork from here" at one turn of a chat. */
			type: "rewind_conversation" | "fork_conversation";
			conversationId: string;
			turnId: string;
			/** Echoed in the `history.changed` or `error` answer. */
			requestId: string;
	  }
	| {
			/** The person's own snooze, settle and unread state. */
			type: "set_chat_state";
			conversationId: string;
			change: WorkspaceChatStateChange;
	  }
	| {
			/** Pin a message of a chat, change its note, or unpin it. */
			type: "set_message_pin";
			conversationId: string;
			pin: WorkspaceChatPinChange;
	  }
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
