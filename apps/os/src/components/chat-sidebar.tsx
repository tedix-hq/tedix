import { ConversationsEmpty } from "@/components/conversations-empty";
import { useConversationActions } from "@/components/chat-sidebar-actions";
import { useConversationList } from "@/components/chat-sidebar-list";
import { EndOfList } from "@/components/end-of-list";
import type { OlderChats } from "@/components/use-older-chats";
import { ChatGroupDialog } from "@/components/chat-group-dialog";
import { ChatTopics, useChatTopics } from "@/components/chat-topics";
import {
	afterMenuCloses,
	type ConversationListRow,
} from "@/components/conversation-list-row";
import { ConversationListView } from "@/components/conversation-list";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Text } from "@/components/kumo/text";
import { SidebarLoading } from "@/components/kumo/sidebar";
import { WithTooltip } from "@/components/kumo/tooltip";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { useChatGroups } from "@/lib/chat-groups";
import { dropFilesOnChat } from "@/lib/chat-dropped-files";
import {
	parseTediChatConversationId,
	type TediChatListRow,
} from "@/lib/chat-tedi-conversations";
import { homeConversationsQueryKey } from "@/lib/query-options/home";
import { isPoppedOutWindow } from "@/lib/desktop-pop-out";
import { isLocalSession } from "@/lib/local-inference";
import { planHasEnded } from "@/lib/plan-ended";
import { runtimeEntitlementsQueryOptions } from "@/lib/query-options/tedis";
import { useQuery } from "@tanstack/react-query";
import { DotsThree, Plus } from "@phosphor-icons/react";
import { type ReactNode, useState } from "react";

/** Query key shared by every conversations read + mutation invalidation. */
export const CHAT_CONVERSATIONS_QUERY_KEY = homeConversationsQueryKey();

export function ChatSidebar({
	readOnly,
	activeConversationId,
	onSelect,
	workspaceId,
	topicId,
	onSelectTopic,
	listPending,
	extraConversations,
	personalWorkspace,
	importAction,
	older,
	onShowArchived,
}: {
	readOnly?: boolean;
	importAction?: ReactNode;
	/** Chats past the newest ones, read as the end of the list comes into view. */
	older?: OlderChats;
	onShowArchived?: (showArchived: boolean) => void;
	/** Where new chats run; a search also finds its replies by their words. */
	personalWorkspace?: Pick<
		OsWorkspace,
		"id" | "organizationId" | "name" | "visibility"
	>;
	topicId: string | null;
	onSelectTopic: (workspaceId: string) => void;
	/** `null` means the synthetic "new conversation" state (no thread yet). */
	activeConversationId: string | null;
	onSelect: (conversationId: string | null) => void;
	/** When present, list only conversations durably associated with this Workspace. */
	workspaceId?: string;
	/**
	 * Conversations kept in the private workspace, listed with
	 * the Home ones by recency, plus recent chats from other workspaces.
	 */
	listPending: boolean;
	extraConversations?: readonly TediChatListRow[];
}) {
	const local = isLocalSession();
	const plan = useQuery({
		...runtimeEntitlementsQueryOptions(),
		staleTime: 60_000,
		enabled: !local,
	});
	const planEnded = !local && planHasEnded(plan.data?.entitlement);
	const [showArchived, setShowArchived] = useState(false);
	// Chats an automation started (checks, lanes, MCP callers) stay out of the
	// list until asked for; the open one always stays.
	const [showAutomated, setShowAutomated] = useState(false);
	const chatGroups = useChatGroups();
	const [namingGroup, setNamingGroup] = useState(false);
	const list = useConversationList({
		activeConversationId,
		workspaceId,
		extraConversations,
		personalWorkspace,
		showArchived,
		showAutomated,
	});
	const {
		search,
		setSearch,
		debouncedSearch,
		normalizedSearch,
		conversations,
		messageSearch,
	} = list;
	const actions = useConversationActions({
		activeConversationId,
		onSelect,
		workspaceId,
		personalWorkspace,
		showArchived,
		showAutomated,
		normalizedSearch,
		activeAutomatedId: list.activeAutomated?.id,
		extras: list.extras,
	});
	const topics = useChatTopics(topicId, personalWorkspace);
	const rows = list
		.buildRows(actions.menuActions, actions.isConversationPending)
		.map((row) => {
			const unread = topics.unreadByChat.get(row.id);
			return unread ? { ...row, unread } : row;
		});
	const topicOrder = new Map(
		topics.shortcuts.map((topic, index) => [topic.id, index + 1]),
	);
	if (topicId) topicOrder.set(topicId, 0);
	const groups = new Map<
		string,
		{ key: string; label: string; rows: ConversationListRow[] }
	>();
	for (const row of rows.toSorted(
		(a, b) =>
			Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
			Date.parse(b.at) - Date.parse(a.at),
	)) {
		const key = row.workspaceId ?? "other";
		const label =
			topics.known.get(key)?.name ??
			list.extras.get(row.id)?.workspaceName ??
			(row.workspaceId ? "Workspace" : "Other chats");
		const group = groups.get(key) ?? { key, label, rows: [] };
		group.rows.push(row);
		groups.set(key, group);
	}
	const groupedRows = [...groups.values()].sort(
		(a, b) =>
			(topicOrder.get(a.key) ?? Infinity) -
				(topicOrder.get(b.key) ?? Infinity) || a.label.localeCompare(b.label),
	);
	const topicName = topicId ? topics.known.get(topicId)?.name : undefined;
	const failure =
		conversations.isError || messageSearch.isError ? (
			<>
				{messageSearch.isError && (
					<LoadError
						title="Messages could not be searched"
						error={messageSearch.error}
						onRetry={() => void messageSearch.refetch()}
						retrying={messageSearch.isFetching}
					/>
				)}
				{conversations.isError && (
					<LoadError
						title="Chats are unavailable"
						error={conversations.error}
						onRetry={() => {
							void conversations.refetch();
						}}
						retrying={conversations.isFetching}
					/>
				)}
			</>
		) : null;

	return (
		<ConversationListView
			empty={
				readOnly ? (
					<ConversationsEmpty description="Chats shared with you will appear here." />
				) : planEnded ? (
					<ConversationsEmpty description="Chats start again once a plan is chosen." />
				) : undefined
			}
			chatGroups={{
				control: chatGroups,
				fullId: (id) => id,
				showEmpty: true,
				onFirstGroup: () => setNamingGroup(true),
			}}
			chatShortcuts={!isPoppedOutWindow()}
			className="gap-2"
			activeId={activeConversationId}
			maxTitleLength={200}
			onQueryChange={setSearch}
			onRename={(conversationId, title) =>
				actions.rename.mutate({ conversationId, title })
			}
			onSelect={(conversationId) => {
				actions.read(conversationId);
				onSelect(conversationId);
			}}
			placeholder={
				listPending || conversations.isPending || messageSearch.isFetching ? (
					<SidebarLoading label="Loading chats" />
				) : (
					failure
				)
			}
			query={search}
			onDropFiles={(conversationId, files) => {
				const address = parseTediChatConversationId(conversationId);
				if (!address) return;
				dropFilesOnChat(address.workspaceId, address.conversationId, files);
				actions.read(conversationId);
				onSelect(conversationId);
			}}
			selectionActions={(ids, clear) =>
				actions.selectionActions(list.conversationsById(ids), clear)
			}
			rows={rows}
			groups={groupedRows}
			searching={
				search !== debouncedSearch ||
				(conversations.isFetching && !conversations.isFetchingNextPage)
			}
			toolbar={
				<>
					<ChatTopics
						activeId={topicId}
						topics={topics.shortcuts}
						unread={topics.unreadByTopic}
						onSelect={onSelectTopic}
					/>
					<div className="flex items-center justify-between gap-1 border-t border-kumo-hairline pt-2 pl-3">
						<Text
							as="h2"
							className="m-0 min-w-0 truncate"
							role="label"
							tone="secondary"
							weight="medium"
						>
							Recent chats
						</Text>
						{/* Conversations have no create verb — a thread exists once its first
					    message is enqueued, so New is a synthetic unselected state. */}
						<div className="flex shrink-0 items-center gap-1">
							<DropdownMenu>
								<WithTooltip label="Chat list options">
									<DropdownMenuTrigger
										render={
											<Button
												size="icon-sm"
												variant="ghost"
												aria-label="Chat list options"
												icon={<DotsThree size={16} />}
											/>
										}
									/>
								</WithTooltip>
								<DropdownMenuContent>
									<DropdownMenuItem
										onClick={() => afterMenuCloses(() => setNamingGroup(true))}
									>
										New folder…
									</DropdownMenuItem>
									<DropdownMenuItem
										onClick={() => {
											setShowArchived(!showArchived);
											onShowArchived?.(!showArchived);
										}}
									>
										{showArchived ? "Hide archived" : "Show archived"}
									</DropdownMenuItem>
									<DropdownMenuItem
										onClick={() => setShowAutomated((value) => !value)}
									>
										{showAutomated
											? "Hide automated chats"
											: "Show automated chats"}
									</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
							{!readOnly && (
								<>
									{" "}
									{importAction}
									<Button
										size="sm"
										variant="ghost"
										icon={<Plus size={14} />}
										aria-label={
											topicName ? `New chat in ${topicName}` : "New chat"
										}
										onClick={() => onSelect(null)}
									>
										New
									</Button>
								</>
							)}
						</div>
					</div>
				</>
			}
			footer={
				<>
					{rows.length > 0 && failure}
					{conversations.hasNextPage && (
						<Button
							size="sm"
							variant="ghost"
							className="w-fit text-kumo-subtle"
							loading={conversations.isFetchingNextPage}
							onClick={() => conversations.fetchNextPage()}
						>
							{normalizedSearch ? "Search older chats" : "Show older chats"}
						</Button>
					)}
					{older?.error ? (
						<LoadError
							title="Older chats could not be loaded"
							error={older.error}
							onRetry={older.retry}
							retrying={older.loading}
						/>
					) : null}
					{older?.loading ? (
						<SidebarLoading label="Loading older chats" />
					) : null}
					<EndOfList
						onReach={
							listPending || search
								? null
								: () => {
										if (older?.hasMore) older.load(showArchived);
										if (
											conversations.hasNextPage &&
											!conversations.isFetching &&
											!conversations.isError
										)
											void conversations.fetchNextPage();
									}
						}
					/>
					{actions.footer}
					<ChatGroupDialog
						chatIds={namingGroup ? [] : null}
						control={chatGroups}
						onClose={() => setNamingGroup(false)}
					/>
				</>
			}
		/>
	);
}
