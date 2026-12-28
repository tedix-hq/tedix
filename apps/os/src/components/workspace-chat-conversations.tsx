import "./workspace-chat-conversations.css";
import {
	Archive,
	ArrowCounterClockwise,
	ArrowLeft,
	Bell,
	BellSlash,
	Sparkle,
	Trash,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import type {
	WorkspaceChatPersonState,
	WorkspaceChatStateChange,
} from "@tedix/api-contract/schemas/workspace-chat-state";
import { type ReactNode, useState } from "react";
import { useBulkChatActions } from "@/components/chat-bulk-actions";
import { useRegenerateTitle } from "@/components/chat-sidebar-mutations";
import { ChatSnoozeDialog } from "@/components/chat-snooze-dialog";
import { chatStateActions, snoozeChat } from "@/components/chat-state-actions";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ConversationListView } from "@/components/conversation-list";
import type { ConversationListRow } from "@/components/conversation-list-row";
import { RenameField } from "@/components/conversation-rename-field";
import { ConversationsEmpty } from "@/components/conversations-empty";
import { EndOfList } from "@/components/end-of-list";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { ListSkeleton } from "@/components/list-skeleton";
import { useOlderConversations } from "@/components/use-older-chats";
import { useSideChatsToDelete } from "@/components/use-side-chats-to-delete";
import {
	changeOlderConversation,
	olderChatsKey,
	olderChatsQueryKey,
} from "@/lib/recent-workspace-chats-cache";
import type { ConversationChange } from "@/lib/workspace-chat-client";
import { chatShelf, useSnoozeClock, withChatStates } from "@/lib/chat-state";
import { shortDeadline } from "@/lib/time";
import {
	parseTediChatConversationId,
	tediChatConversationId,
} from "@/lib/chat-tedi-conversations";
import { dropFilesOnChat } from "@/lib/chat-dropped-files";
import { offerUndo } from "@/lib/undo-toast";
import { agentConversations, ownConversations } from "@/lib/workspace-agents";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import { cn } from "@/lib/utils";

const UNTITLED = "Untitled chat";
/** The object keeps at most this many characters of a name. */
const TITLE_LIMIT = 80;

/** When someone last wrote in the conversation; a rename does not move it. */
function lastActiveAt(conversation: ConversationSummary): string {
	return conversation.lastTurnAt ?? conversation.updatedAt;
}

/**
 * The open conversation's name in the thread header. Someone who may change
 * the conversation clicks it to rename; `onRename` is null while they may not.
 */
export function ConversationTitle({
	title,
	fallback,
	onRename,
}: {
	title: string | null;
	fallback: string;
	onRename: ((title: string) => void) | null;
}) {
	const [editing, setEditing] = useState(false);
	if (editing && onRename)
		return (
			<RenameField
				maxLength={TITLE_LIMIT}
				title={title}
				onCancel={() => setEditing(false)}
				onSave={(next) => {
					onRename(next);
					setEditing(false);
				}}
			/>
		);
	if (!onRename)
		return (
			<Text as="strong" role="label" className="truncate">
				{title ?? fallback}
			</Text>
		);
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<Button
						className="workspace-chat-title"
						onClick={() => setEditing(true)}
						size="sm"
						type="button"
						variant="ghost"
					/>
				}
			>
				<Text as="strong" role="label" className="truncate">
					{title ?? fallback}
				</Text>
			</TooltipTrigger>
			<TooltipContent>Rename chat</TooltipContent>
		</Tooltip>
	);
}

/**
 * Which conversations notify the signed-in person. A conversation starts
 * notifying when they first post or are mentioned in it; `set` is their own
 * choice for one conversation and stays until they change it.
 */
export type ConversationNotifications = {
	on: ReadonlySet<string>;
	set: (conversationId: string, on: boolean) => void;
};

/** The workspace chat's conversations in the shared list. */
export function ConversationList({
	workspaceId,
	conversations: newest,
	loading = false,
	onOpenAgents,
	activeId,
	activeRunning,
	activePendingApprovals,
	onSelect,
	onChange,
	unread,
	notifications,
	brief,
	chatStates = [],
	onStateChange,
}: {
	workspaceId: string;
	/** The newest conversations the object named, the archived ones included. */
	conversations: ConversationSummary[];
	/** True until the workspace has reported its initial conversation list. */
	loading?: boolean;
	/**
	 * Set where an Agents view lists the conversations an agent started; they
	 * are then left out here. The list has no link to it: the Files rail
	 * opens Agents.
	 */
	onOpenAgents?: () => void;
	activeId: string | null;
	/** The open conversation's own turn is working, as this tab sees it. */
	activeRunning: boolean;
	/** Changes waiting in the open conversation, as this tab sees it. */
	activePendingApprovals: number;
	onSelect: (conversationId: string | null) => void;
	/** Null while the chat is not connected: nothing can be changed. */
	onChange: ((change: ConversationChange) => void) | null;
	unread?: ReadonlyMap<string, number>;
	/** Left out while it is not known; the menu then has no notification item. */
	notifications?: ConversationNotifications;
	brief?: ReactNode;
	/** The reader's own snooze, settle and unread state. */
	chatStates?: readonly WorkspaceChatPersonState[];
	/** Null or absent: their state cannot be changed now. */
	onStateChange?:
		| ((conversationId: string, change: WorkspaceChatStateChange) => void)
		| null;
}) {
	const queryClient = useQueryClient();
	const [showArchived, setShowArchived] = useState(false);
	// The connection names the newest only; the rest is read at the list's end.
	const workspace = { id: workspaceId };
	const olderActive = useOlderConversations(workspace, newest, false);
	const olderArchived = useOlderConversations(workspace, newest, true);
	const older = showArchived ? olderArchived : olderActive;
	const named = new Set(newest.map((conversation) => conversation.id));
	const all = withChatStates(
		[
			...newest,
			...[...olderActive.rows, ...olderArchived.rows].filter(
				(conversation) => !named.has(conversation.id),
			),
		],
		chatStates,
	);
	const now = useSnoozeClock(all);
	const [snoozing, setSnoozing] = useState<string | null>(null);
	/** A change the connection reports only for the conversations it named. */
	const change =
		onChange &&
		((next: ConversationChange) => {
			onChange(next);
			if (!("conversationId" in next) || named.has(next.conversationId)) return;
			changeOlderConversation<ConversationSummary>(
				queryClient,
				workspaceId,
				next.conversationId,
				(row) =>
					next.type === "rename_conversation"
						? { ...row, title: next.title }
						: null,
			);
			if (next.type === "archive_conversation")
				void queryClient.invalidateQueries({
					queryKey: olderChatsQueryKey(workspace, next.archived),
				});
		});
	const agentsListedElsewhere = !!onOpenAgents;
	const conversations = agentsListedElsewhere ? ownConversations(all) : all;
	const agentRuns = agentsListedElsewhere ? agentConversations(all) : [];
	const [query, setQuery] = useState("");
	const [deleting, setDeleting] = useState<ConversationSummary | null>(null);
	const sideChats = useSideChatsToDelete(
		deleting ? tediChatConversationId(workspaceId, deleting.id) : null,
	);
	const archivedCount = conversations.filter((row) => row.archivedAt).length;
	const viewingArchived = showArchived && archivedCount > 0;
	const searched = query.trim().toLowerCase();
	const isWorking = (conversation: ConversationSummary) =>
		(conversation.id === activeId && activeRunning) ||
		conversation.running === true;
	const regenerateTitle = useRegenerateTitle((id) => {
		// The connection reports it only for the chats it named.
		if (!named.has(parseTediChatConversationId(id)?.conversationId ?? ""))
			void queryClient.invalidateQueries({ queryKey: olderChatsKey() });
	});
	const bulk = useBulkChatActions({
		deleteNote:
			"These chats and their messages are deleted for everyone in this workspace. Files they saved stay.",
		run: (conversationId, next) => {
			if (next.type === "state") onStateChange?.(conversationId, next.change);
			else if (next.type === "archive")
				change?.({
					type: "archive_conversation",
					conversationId,
					archived: next.archived,
				});
			else change?.({ type: "delete_conversation", conversationId });
		},
	});
	const row = (conversation: ConversationSummary): ConversationListRow => {
		const active = conversation.id === activeId;
		const working = isWorking(conversation);
		const notifying = notifications?.on.has(conversation.id) ?? false;
		const setArchived = (archived: boolean) =>
			change?.({
				type: "archive_conversation",
				conversationId: conversation.id,
				archived,
			});
		const shelf = conversation.archivedAt
			? undefined
			: chatShelf(conversation, now);
		return {
			id: conversation.id,
			title: conversation.title ?? UNTITLED,
			at: lastActiveAt(conversation),
			pinned: Boolean(conversation.pinnedAt),
			importedSideChat: conversation.importedSideChat,
			takesFiles: true,
			working,
			needsYou: active
				? activePendingApprovals > 0
				: (conversation.pendingApprovals ?? 0) > 0,
			unread: unread?.get(conversation.id) ?? 0,
			markedUnread: !!conversation.unreadAt,
			shelf,
			shelfNote:
				searched && shelf
					? shelf === "settled"
						? "Settled"
						: `Snoozed until ${shortDeadline(conversation.snoozedUntil!)}`
					: undefined,
			pending:
				regenerateTitle.isPending &&
				regenerateTitle.variables ===
					tediChatConversationId(workspaceId, conversation.id),
			actions: [
				{
					label: "Regenerate title",
					icon: <Sparkle aria-hidden size={14} />,
					disabled: regenerateTitle.isPending,
					onSelect: () =>
						regenerateTitle.mutate(
							tediChatConversationId(workspaceId, conversation.id),
						),
				},
				...(onStateChange && !conversation.archivedAt
					? chatStateActions({
							state: conversation,
							now,
							change: (next) => onStateChange(conversation.id, next),
							onSnooze: () => setSnoozing(conversation.id),
						})
					: []),
				{
					label: conversation.archivedAt ? "Restore" : "Archive",
					icon: conversation.archivedAt ? (
						<ArrowCounterClockwise aria-hidden size={14} />
					) : (
						<Archive aria-hidden size={14} />
					),
					onSelect: () => {
						const archived = !conversation.archivedAt;
						setArchived(archived);
						if (archived) offerUndo("Chat archived", () => setArchived(false));
					},
				},
				...(notifications
					? [
							{
								label: notifying
									? "Turn off notifications"
									: "Turn on notifications",
								icon: notifying ? (
									<BellSlash aria-hidden size={14} />
								) : (
									<Bell aria-hidden size={14} />
								),
								title: notifying
									? "Stop notifications for this chat. Approval requests still notify you."
									: "Get notified about new messages and agent results here.",
								onSelect: () => notifications.set(conversation.id, !notifying),
							},
						]
					: []),
				{
					label: "Delete",
					icon: <Trash aria-hidden size={14} />,
					destructive: true,
					disabled: working,
					title: working ? "Stop the reply first" : undefined,
					onSelect: () => setDeleting(conversation),
				},
			],
		};
	};
	const rows = conversations
		.filter(
			(conversation) =>
				!!conversation.archivedAt === viewingArchived &&
				(!searched ||
					(conversation.title ?? UNTITLED).toLowerCase().includes(searched)),
		)
		.map(row);
	const toolbar = viewingArchived ? (
		<div className="flex items-center justify-between gap-2">
			<Button onClick={() => setShowArchived(false)} size="sm" variant="ghost">
				<ArrowLeft aria-hidden />
				Conversations
			</Button>
			<Text as="strong" role="label">
				Archived
			</Text>
		</div>
	) : conversations.length || brief ? (
		<div
			// Alone, the brief keeps the place it has in an open conversation.
			className={cn(
				"flex flex-wrap items-center gap-2",
				conversations.length === 0 && "justify-end",
			)}
		>
			{conversations.length > 0 && (
				<Button onClick={() => onSelect(null)} size="sm" variant="secondary">
					New chat
				</Button>
			)}
			{brief}
			{archivedCount > 0 ? (
				<Button onClick={() => setShowArchived(true)} size="sm" variant="ghost">
					Archived ({archivedCount})
				</Button>
			) : null}
		</div>
	) : null;
	return (
		<ConversationListView
			activeId={activeId}
			className="workspace-chat-list"
			empty={
				agentRuns.length > 0 ? (
					// Not an empty workspace: every conversation in it is an agent's run.
					<ConversationsEmpty
						description="The ones agents started are under Agents."
						title="No chats of your own here"
					/>
				) : (
					<ConversationsEmpty
						description="Send a message to start one."
						title="No chats in this workspace yet"
					/>
				)
			}
			footer={
				<>
					{older.query.error ? (
						<LoadError
							title="Older chats could not be loaded"
							error={older.query.error}
							onRetry={() => void older.query.refetch()}
							retrying={older.query.isFetching}
						/>
					) : older.query.isFetching ? (
						<div
							aria-busy="true"
							aria-label="Loading older chats"
							role="status"
						>
							<ListSkeleton rows={2} rowClassName="h-10" />
						</div>
					) : null}
					{/* A search keeps reading, so it covers every conversation. */}
					<EndOfList
						onReach={
							loading ||
							!older.hasMore ||
							older.query.isFetching ||
							older.query.error
								? null
								: older.load
						}
					/>
					{bulk.dialogs}
					<ChatSnoozeDialog
						onOpenChange={(open) => {
							if (!open) setSnoozing(null);
						}}
						onSnooze={(until) => {
							const conversation = all.find((row) => row.id === snoozing);
							if (conversation && onStateChange)
								snoozeChat(conversation, until, (next) =>
									onStateChange(conversation.id, next),
								);
						}}
						open={snoozing !== null}
					/>
					<ConfirmDialog
						confirmLabel="Delete"
						description={
							deleting
								? `“${deleting.title ?? UNTITLED}” and its messages are deleted for everyone in this workspace. Files it saved stay. This cannot be undone.${sideChats.note}`
								: null
						}
						destructive
						isPending={sideChats.deleting}
						confirmDisabled={sideChats.checking || sideChats.error !== null}
						error={sideChats.error ?? sideChats.deleteError}
						onConfirm={() => {
							void sideChats.deleteSideChats().then(
								() => {
									if (deleting)
										change?.({
											type: "delete_conversation",
											conversationId: deleting.id,
										});
									setDeleting(null);
								},
								// The dialog shows why.
								() => {},
							);
						}}
						onOpenChange={(open) => {
							if (!open) setDeleting(null);
						}}
						open={deleting !== null}
						pendingLabel="Deleting…"
						title="Delete chat"
					/>
				</>
			}
			maxTitleLength={TITLE_LIMIT}
			menusDisabled={!change}
			onQueryChange={setQuery}
			onRename={
				change
					? (conversationId, title) =>
							change({
								type: "rename_conversation",
								conversationId,
								title,
							})
					: null
			}
			onDropFiles={(conversationId, files) => {
				dropFilesOnChat(workspaceId, conversationId, files);
				onSelect(conversationId);
			}}
			onSelect={onSelect}
			selectionActions={(ids, clear) =>
				bulk.actions(
					all
						.filter((conversation) => ids.includes(conversation.id))
						.map((conversation) => ({
							id: conversation.id,
							fullId: tediChatConversationId(workspaceId, conversation.id),
							state: onStateChange ? conversation : undefined,
							archived: !!conversation.archivedAt,
							running: isWorking(conversation),
						})),
					clear,
				)
			}
			placeholder={
				loading ? (
					<div aria-busy="true" aria-label="Loading chats" role="status">
						<ListSkeleton rows={5} rowClassName="h-10" />
					</div>
				) : undefined
			}
			query={query}
			rows={rows}
			toolbar={toolbar}
		/>
	);
}
