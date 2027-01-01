import * as z from "zod";
import { OsAccessRequestSchema } from "./os-collaborators";
import { OutputReaderNoticeSchema } from "./output-reader-notice";
import { WorkspaceChatStateFields } from "./workspace-chat-state";

/**
 * What is new for one person in the workspaces they have opened: chat
 * messages, agent results and file changes that someone else made since the
 * person last looked. Chat counts only in the conversations the person took
 * part in or turned notifications on for; a request for a decision counts in
 * every conversation.
 */

/** A workspace feed sequence number. */
const WorkspaceFeedPositionSchema = z
	.number()
	.int()
	.positive()
	.max(Number.MAX_SAFE_INTEGER);

export const WorkspaceUnreadKindSchema = z.enum([
	/** A person posted in the workspace chat. */
	"message",
	/** An agent finished its reply. */
	"agent_reply",
	"scheduled_reminder",
	/** An agent run stopped without finishing. */
	"agent_stopped",
	/** An agent is waiting for a decision. */
	"needs_decision",
	/** A file was changed. */
	"file",
	/** A person mentioned the reader in a Work Item comment. */
	"work_mention",
	/** Someone mentioned the reader in a comment on a file. */
	"file_mention",
	/** Someone commented on the reader's file, or answered in a thread they wrote in. */
	"file_comment",
	/** Someone suggested changes to the reader's document. */
	"file_suggestion",
	"file_suggestion_accepted",
	"file_suggestion_refused",
	"file_thread_resolved",
	/** A routine comment on a task the reader follows. Mentions are separate. */
	"task_comment",
	"task_failed",
	"task_completed",
	"task_cancelled",
	/** Someone gave the reader a task to do. */
	"task_assigned",
	/** A reviewer sent the reader's result back with a remark. */
	"task_sent_back",
	/** Someone changed what the reader's open task asks for. */
	"task_changed",
	/** The person doing a task the reader gave them moved its dates. */
	"task_dates_moved",
	/** The due day of a task the reader does has come. */
	"task_due",
	/** Someone shared a file, an app or a workspace with the reader. */
	"shared",
	/** The owner answered the reader's request for access. */
	"access_given",
	"access_declined",
	"member_joined",
	"chat_correction",
]);
export type WorkspaceUnreadKind = z.infer<typeof WorkspaceUnreadKindSchema>;

const unreadAsks: ReadonlySet<WorkspaceUnreadKind> = new Set([
	"needs_decision",
	"agent_stopped",
	"task_failed",
	"task_assigned",
	"task_sent_back",
	"task_changed",
	"task_due",
	"work_mention",
	"file_mention",
	"file_suggestion",
]);

export function unreadItemAsks(item: { kind: WorkspaceUnreadKind }): boolean {
	return unreadAsks.has(item.kind);
}

const MovedDateSchema = z.object({
	from: z.string().nullable(),
	to: z.string().nullable(),
});
export const TaskDatesMovedSchema = z.object({
	dueDate: MovedDateSchema.optional(),
	startAt: MovedDateSchema.optional(),
});
export type TaskDatesMoved = z.infer<typeof TaskDatesMovedSchema>;

export const WorkspaceUnreadItemSchema = z.object({
	/** Stable within the workspace: the feed position of the newest change. */
	id: z.string(),
	kind: WorkspaceUnreadKindSchema,
	/** True when an agent, not a person, made the change. */
	byAgent: z.boolean(),
	actorId: z.string(),
	occurredAt: z.string(),
	/** Set for a file and for comments on it. */
	outputId: z.string().optional(),
	/** An approved revision announced to readers who explicitly follow the file. */
	readerNotice: OutputReaderNoticeSchema.optional(),
	/** A link to the place in the file where the activity happened. */
	passage: z.string().optional(),
	/** Set for task news and mentions. */
	workItemId: z.string().optional(),
	/** Set for a due task: the date it is due. */
	dueDate: z.string().optional(),
	/** Set when the dates of a task moved: the old and the new ones. */
	dates: TaskDatesMovedSchema.optional(),
	/** The name of the file, task or chat. */
	title: z.string().nullable().optional(),
	/** The person or tedi behind `actorId`, when it can still be named. */
	actorName: z.string().optional(),
	note: z.string().max(500).optional(),
	/** Set for chat rows once the workspace records them. */
	conversationId: z.string().optional(),
	chatScheduleId: z.string().uuid().optional(),
	turnId: z.string().optional(),
	/** Set for a share: the address that opens it. */
	path: z.string().startsWith("/").optional(),
});
/** The reader's calendar day and the instant it began for them. */
export const ReaderTodaySchema = z.strictObject({
	day: z.iso.date(),
	instant: z.iso.datetime(),
});
export type ReaderToday = z.infer<typeof ReaderTodaySchema>;

export type WorkspaceUnreadItem = z.infer<typeof WorkspaceUnreadItemSchema>;

export const WorkspaceUnreadCountsSchema = z.object({
	workspaceId: z.string(),
	/** Unread chat messages and agent results. */
	chat: z.number().int().nonnegative(),
	/** Files changed by someone else and not opened since. */
	files: z.number().int().nonnegative(),
	total: z.number().int().nonnegative(),
});

export const WorkspaceUnreadSummarySchema = z.object({
	/** A scan limit was reached; more unread items may exist. */
	partial: z.literal(true).optional(),
	/** Readable unread notices, excluding requests for a decision. */
	total: z.number().int().nonnegative(),
	workspaces: z.array(WorkspaceUnreadCountsSchema),
});
export type WorkspaceUnreadSummary = z.infer<
	typeof WorkspaceUnreadSummarySchema
>;

const WorkspaceUnreadAnchorSchema = z.object({
	turnId: z.string(),
	part: z.enum(["message", "reply"]),
});
export type WorkspaceUnreadAnchor = z.infer<typeof WorkspaceUnreadAnchorSchema>;

export const WorkspaceUnreadStateSchema = WorkspaceUnreadCountsSchema.extend({
	/** Ids of the files with unread changes. */
	fileIds: z.array(z.string()),
	/** Unread chat rows per conversation; an empty id stands for rows that name none. */
	conversations: z.array(
		z.object({
			conversationId: z.string(),
			count: z.number().int().positive(),
			/** Feed position of the newest unread row counted here; a chat mark passes it back as its bound. */
			position: WorkspaceFeedPositionSchema,
			/** Oldest unread row that names a turn in this conversation. */
			firstUnread: WorkspaceUnreadAnchorSchema.optional(),
		}),
	),
	/**
	 * Ids of the conversations the person gets notifications for: the ones
	 * they took part in or turned on, minus the ones they turned off. A
	 * request for a decision notifies in every conversation.
	 */
	notifyingConversationIds: z.array(z.string()),
});
export type WorkspaceUnreadState = z.infer<typeof WorkspaceUnreadStateSchema>;

export const WorkspaceUnreadGroupSchema = z.object({
	workspaceId: z.string(),
	workspaceName: z.string(),
	latestAt: z.string(),
	items: z.array(WorkspaceUnreadItemSchema),
});
export const WorkspaceUnreadListSchema = z.object({
	/** A scan limit was reached; more unread items may exist. */
	partial: z.literal(true).optional(),
	/** Readable unread notices, excluding requests for a decision. */
	total: z.number().int().nonnegative(),
	/** Includes decision events for chat approval toasts. */
	groups: z.array(WorkspaceUnreadGroupSchema),
	workMentions: z.array(WorkspaceUnreadItemSchema).optional(),
	taskNews: z.array(WorkspaceUnreadItemSchema).optional(),
	shares: z.array(WorkspaceUnreadItemSchema).optional(),
	memberJoins: z.array(WorkspaceUnreadItemSchema).optional(),
	chatCorrections: z.array(WorkspaceUnreadItemSchema).optional(),
	/** People asking the reader for access; each waits for an answer. */
	accessRequests: z.array(OsAccessRequestSchema).optional(),
});
export type WorkspaceUnreadList = z.infer<typeof WorkspaceUnreadListSchema>;

export const MarkInboxUpdatesReadInputSchema = z.strictObject({
	updates: z
		.array(
			z.strictObject({
				workspaceId: z.string().uuid().optional(),
				id: z.string().min(1).max(200),
				kind: WorkspaceUnreadKindSchema,
				occurredAt: z.string().min(1).max(64),
			}),
		)
		.min(1)
		.max(6300),
});
export type InboxUpdateRef = z.infer<
	typeof MarkInboxUpdatesReadInputSchema
>["updates"][number];

/** The reference the Inbox button and chat send for one routine update. */
export function inboxUpdateRef(
	{ id, kind, occurredAt }: WorkspaceUnreadItem,
	workspaceId?: string,
): InboxUpdateRef {
	return { id, kind, occurredAt, workspaceId };
}

/**
 * Every routine update the "Mark updates as read" button would clear for this
 * list: everything but requests that wait for the person. Task news, shares
 * and new members belong to no workspace group, so they carry no workspaceId.
 */
export function routineInboxUpdates(
	list: WorkspaceUnreadList,
): InboxUpdateRef[] {
	return [
		...list.groups.flatMap(({ workspaceId, items }) =>
			items
				.filter((item) => !unreadItemAsks(item))
				.map((item) => inboxUpdateRef(item, workspaceId)),
		),
		...[
			...(list.taskNews ?? []),
			...(list.shares ?? []),
			...(list.memberJoins ?? []),
			...(list.chatCorrections ?? []),
		]
			.filter((item) => !unreadItemAsks(item))
			.map((item) => inboxUpdateRef(item)),
	];
}

export function inboxUpdateKey({
	workspaceId,
	id,
	kind,
	occurredAt,
}: InboxUpdateRef) {
	return JSON.stringify([workspaceId ?? null, kind, id, occurredAt]);
}

export const ResourceNewsTargetSchema = z.discriminatedUnion("type", [
	z.strictObject({ type: z.literal("task"), id: z.string().uuid() }),
	z.strictObject({
		type: z.literal("file"),
		id: z.string().uuid(),
		workspaceId: z.string().uuid(),
	}),
	z.strictObject({
		type: z.literal("inbox_kind"),
		kind: z.literal("task_comment"),
	}),
]);
export type ResourceNewsTarget = z.infer<typeof ResourceNewsTargetSchema>;
export const ResourceNewsChoiceSchema = z.enum(["default", "follow", "mute"]);
export type ResourceNewsChoice = z.infer<typeof ResourceNewsChoiceSchema>;
export const ResourceNewsSettingsSchema = z.object({
	choice: ResourceNewsChoiceSchema,
	getsUpdates: z.boolean(),
});

export const WorkspaceMarkReadInputSchema = z.object({
	workspaceId: z.string().uuid(),
	target: z.discriminatedUnion("type", [
		z.object({
			type: z.literal("chat"),
			/** One conversation; leave out to mark every conversation read. */
			conversationId: z.string().min(1).max(200).optional(),
			/**
			 * Newest feed position the person saw. Rows after it stay unread;
			 * leave out to mark up to the workspace's newest position.
			 */
			position: WorkspaceFeedPositionSchema.optional(),
		}),
		z.object({ type: z.literal("file"), outputId: z.string().uuid() }),
		z.object({ type: z.literal("all") }),
		/** The person opened the workspace: starts their marker on a first visit, changes nothing after. */
		z.object({ type: z.literal("visit") }),
	]),
});

export const WorkspaceChatNotificationsInputSchema = z.object({
	workspaceId: z.string().uuid(),
	conversationId: z.string().min(1).max(200),
	/** True to get notifications for this conversation, false to stop them. */
	on: z.boolean(),
});

/**
 * A workspace chat the person took part in, for Home's recent list. Only
 * chats in workspaces the person can still open are listed.
 */
export const WorkspaceRecentChatSchema = z.object({
	workspaceId: z.string(),
	workspaceName: z.string(),
	conversationId: z.string(),
	title: z.string().nullable(),
	lastMessageAt: z.string(),
	pinnedAt: z.string().optional(),
	/** The tedi that answers the chat; absent for the workspace agent. */
	tediId: z.string().optional(),
	...WorkspaceChatStateFields,
});
export type WorkspaceRecentChat = z.infer<typeof WorkspaceRecentChatSchema>;

export const WorkspaceChatApprovalSchema = z.object({
	conversationId: z.string(),
	conversationTitle: z.string().nullable(),
	approvalId: z.string(),
	title: z.string(),
	at: z.string(),
	count: z.number().int().positive(),
});
export type WorkspaceChatApproval = z.infer<typeof WorkspaceChatApprovalSchema>;

export const WorkspaceChatApprovalsSchema = z.object({
	chats: z.array(
		WorkspaceChatApprovalSchema.extend({
			workspaceId: z.string(),
			workspaceName: z.string(),
		}),
	),
	partial: z.boolean(),
});

export const WorkspaceRecentChatsSchema = z.object({
	chats: z.array(WorkspaceRecentChatSchema),
	/** Set on a `before` page while still older chats remain. */
	more: z.boolean().optional(),
});
