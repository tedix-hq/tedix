import { useConversationActions } from "@/components/chat-sidebar-actions";
import { useConversationList } from "@/components/chat-sidebar-list";
import { ConversationListView } from "@/components/conversation-list";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { SectionTitle } from "@/components/kumo/page";
import { SidebarLoading } from "@/components/kumo/sidebar";
import { WithTooltip } from "@/components/kumo/tooltip";
import type { TediChatListRow } from "@/lib/chat-tedi-conversations";
import { homeConversationsQueryKey } from "@/lib/query-options/home";
import { DotsThree, Plus } from "@phosphor-icons/react";
import { type ReactNode, useState } from "react";

/** Query key shared by every conversations read + mutation invalidation. */
export const CHAT_CONVERSATIONS_QUERY_KEY = homeConversationsQueryKey();

export function ChatSidebar({
	activeConversationId,
	onSelect,
	workspaceId,
	extraConversations,
	personalWorkspace,
	importAction,
}: {
	importAction?: ReactNode;
	/** Where new chats run; a search also finds its replies by their words. */
	personalWorkspace?: { id: string; organizationId: string };
	/** `null` means the synthetic "new conversation" state (no thread yet). */
	activeConversationId: string | null;
	onSelect: (conversationId: string | null) => void;
	/** When present, list only conversations durably associated with this Workspace. */
	workspaceId?: string;
	/**
	 * Conversations kept in the private workspace, listed with
	 * the Home ones by recency, plus recent chats from other workspaces.
	 */
	extraConversations?: readonly TediChatListRow[];
}) {
	const [showArchived, setShowArchived] = useState(false);
	// Chats an automation started (checks, lanes, MCP callers) stay out of the
	// list until asked for; the open one always stays.
	const [showAutomated, setShowAutomated] = useState(false);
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
	const rows = list.buildRows(
		actions.menuActions,
		actions.isConversationPending,
	);

	return (
		<ConversationListView
			activeId={activeConversationId}
			maxTitleLength={200}
			onQueryChange={setSearch}
			onRename={(conversationId, title) =>
				actions.rename.mutate({ conversationId, title })
			}
			onSelect={onSelect}
			placeholder={
				conversations.isPending || messageSearch.isFetching ? (
					<SidebarLoading label="Loading conversations" />
				) : undefined
			}
			query={search}
			rows={rows}
			searching={
				search !== debouncedSearch ||
				(conversations.isFetching && !conversations.isFetchingNextPage)
			}
			toolbar={
				<div className="flex items-center justify-between gap-2">
					<SectionTitle className="m-0 min-w-0 truncate">
						Conversations
					</SectionTitle>
					{/* Conversations have no create verb — a thread exists once its first
					    message is enqueued, so New is a synthetic unselected state. */}
					<div className="flex shrink-0 items-center gap-2">
						<DropdownMenu>
							<WithTooltip label="Conversation list options">
								<DropdownMenuTrigger
									render={
										<Button
											size="icon-sm"
											variant="ghost"
											aria-label="Conversation list options"
											icon={<DotsThree size={16} />}
										/>
									}
								/>
							</WithTooltip>
							<DropdownMenuContent>
								<DropdownMenuItem
									onClick={() => setShowArchived((value) => !value)}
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
						{importAction}
						<Button
							size="sm"
							variant="ghost"
							icon={<Plus size={14} />}
							onClick={() => onSelect(null)}
						>
							New
						</Button>
					</div>
				</div>
			}
			footer={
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
							title="Conversations are unavailable"
							error={conversations.error}
							onRetry={() => {
								void conversations.refetch();
							}}
							retrying={conversations.isFetching}
						/>
					)}
					{conversations.hasNextPage && (
						<Button
							size="sm"
							variant="ghost"
							className="w-fit text-kumo-subtle"
							loading={conversations.isFetchingNextPage}
							onClick={() => conversations.fetchNextPage()}
						>
							{normalizedSearch
								? "Search older conversations"
								: "Show older conversations"}
						</Button>
					)}
					{actions.footer}
				</>
			}
		/>
	);
}
