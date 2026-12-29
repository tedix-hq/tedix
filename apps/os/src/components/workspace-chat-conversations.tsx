import { ArrowLeft, Bell, BellSlash } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import type {
	WorkspaceChatPersonState,
	WorkspaceChatStateChange,
} from "@tedix/api-contract/schemas/workspace-chat-state";
import { type ReactNode, useState } from "react";
import { type ActionChat, useChatActions } from "@/components/chat-actions";
import { useCommonChatActions } from "@/components/chat-common-actions";
import { changeConversation } from "@/components/chat-sidebar-mutations";
import { ConversationListView } from "@/components/conversation-list";
import type { ConversationListRow } from "@/components/conversation-list-row";
import { ConversationsEmpty } from "@/components/conversations-empty";
import { EndOfList } from "@/components/end-of-list";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { toast } from "@/components/kumo/toast";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { useOlderConversations } from "@/components/use-older-chats";
import {
	changeOlderConversation,
	olderChatsKey,
	olderChatsQueryKey,
} from "@/lib/recent-workspace-chats-cache";
import type { ConversationChange } from "@/lib/workspace-chat-client";
import { useChatGroups } from "@/lib/chat-groups";
import { chatShelf, useSnoozeClock, withChatStates } from "@/lib/chat-state";
import { errorMessage } from "@/lib/orpc-error";
import { shortDeadline } from "@/lib/time";
import {
	parseTediChatConversationId,
	tediChatConversationId,
} from "@/lib/chat-tedi-conversations";
import { dropFilesOnChat } from "@/lib/chat-dropped-files";
import { agentConversations, ownConversations } from "@/lib/workspace-agents";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import { cn } from "@/lib/utils";

const UNTITLED = "Untitled chat";
/** The object keeps at most this many characters of a name. */
export const TITLE_LIMIT = 80;

/** When someone last wrote in the conversation; a rename does not move it. */
function lastActiveAt(conversation: ConversationSummary): string {
	return conversation.lastTurnAt ?? conversation.updatedAt;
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
	const archivedCount = conversations.filter((row) => row.archivedAt).length;
	const viewingArchived = showArchived && archivedCount > 0;
	const searched = query.trim().toLowerCase();
	const isWorking = (conversation: ConversationSummary) =>
		(conversation.id === activeId && activeRunning) ||
		conversation.running === true;
	const chatGroups = useChatGroups();
	const common = useCommonChatActions();
	const setPinned = (conversationId: string, pinned: boolean) =>
		void changeConversation(
			{
				type: "pin",
				conversationId: tediChatConversationId(workspaceId, conversationId),
				pinned,
			},
			async () => {},
		).then(
			() => {
				// The connection reports it only for the chats it named.
				if (!named.has(conversationId))
					void queryClient.invalidateQueries({ queryKey: olderChatsKey() });
			},
			(error: unknown) =>
				toast.error(errorMessage(error, "Could not update the pin.")),
		);
	const chatActions = useChatActions({
		shared: true,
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
		onNewTitle: (id) => {
			// The connection reports it only for the chats it named.
			if (!named.has(parseTediChatConversationId(id)?.conversationId ?? ""))
				void queryClient.invalidateQueries({ queryKey: olderChatsKey() });
		},
	});
	const target = (conversation: ConversationSummary): ActionChat => ({
		id: conversation.id,
		fullId: tediChatConversationId(workspaceId, conversation.id),
		title: conversation.title ?? UNTITLED,
		state: onStateChange ? conversation : undefined,
		archived: !!conversation.archivedAt,
		running: isWorking(conversation),
	});
	const row = (conversation: ConversationSummary): ConversationListRow => {
		const active = conversation.id === activeId;
		const working = isWorking(conversation);
		const notifying = notifications?.on.has(conversation.id) ?? false;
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
				chatActions.titling ===
				tediChatConversationId(workspaceId, conversation.id),
			actions: chatActions.actions([target(conversation)], {
				extra: [
					...common.actions({
						fullId: tediChatConversationId(workspaceId, conversation.id),
						title: conversation.title ?? UNTITLED,
						pinned: Boolean(conversation.pinnedAt),
						running: working,
						setPinned: (pinned) => setPinned(conversation.id, pinned),
					}),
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
									onSelect: () =>
										notifications.set(conversation.id, !notifying),
								},
							]
						: []),
				],
			}),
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
			chatGroups={{
				control: chatGroups,
				fullId: (id) => tediChatConversationId(workspaceId, id),
				showEmpty: false,
			}}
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
					{chatActions.dialogs}
					{common.dialog}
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
				chatActions.actions(
					all
						.filter((conversation) => ids.includes(conversation.id))
						.map(target),
					{ clear },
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
