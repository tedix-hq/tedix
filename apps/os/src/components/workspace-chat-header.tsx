import {
	ArrowLeft,
	ArrowSquareOut,
	ChatCircleDots,
	DotsThree,
	DownloadSimple,
	ShareNetwork,
	Sparkle,
	Trash,
} from "@phosphor-icons/react";
import type { ReactNode } from "react";
import {
	conversationMarkdownFilename,
	conversationToMarkdown,
	downloadMarkdownFile,
} from "@/lib/conversation-markdown";
import { canPopOutChat, popOutChat } from "@/lib/desktop-pop-out";
import type {
	ConversationChange,
	WorkspaceChatClient,
	WorkspaceChatConnection,
} from "@/lib/workspace-chat-client";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import type { ChatTurn, WorkspaceChatState } from "@/lib/workspace-chat-state";
import { ChatActionsMenu } from "./chat-actions-menu";
import { useRegenerateTitle } from "./chat-sidebar-mutations";
import { ChatFindButton } from "./chat-find";
import { ChatSidebarToggle } from "./chat-sidebar-toggle";
import { Button } from "./kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "./kumo/dropdown-menu";

import { UnreadBadge } from "./unread-badge";
import { useQueryClient } from "@tanstack/react-query";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { osQuery } from "@/lib/os-query-options";
import { offerUndo } from "@/lib/undo-toast";
import { ConversationTitle } from "./workspace-chat-conversations";
import { ConnectionChip } from "./workspace-chat-meta";

export function WorkspaceChatHeader({
	workspaceId,
	conversationId,
	embedded,
	title,
	currentConversation,
	unreadElsewhere,
	state,
	client,
	connection,
	catchingUp,
	brief,
	changeConversation,
	onOpenList,
	onOpenSideChat,
	onMove,
	onDelete,
	onShare,
}: {
	workspaceId: string;
	conversationId: string | null;
	embedded: boolean;
	title: string | null;
	currentConversation: ConversationSummary | undefined;
	unreadElsewhere: number;
	state: WorkspaceChatState;
	client: WorkspaceChatClient | null;
	connection: WorkspaceChatConnection;
	catchingUp: boolean;
	brief: ReactNode;
	changeConversation: ((change: ConversationChange) => void) | null;
	onOpenList: () => void;
	onOpenSideChat?: () => void;
	onMove: () => void;
	onDelete: () => void;
	/** Absent where this chat cannot be shared with a guest. */
	onShare?: () => void;
}) {
	const queryClient = useQueryClient();
	const newTitle = useRegenerateTitle(() =>
		queryClient.invalidateQueries({
			queryKey: osQuery.workspaceUnread.recentChats.key(),
		}),
	);
	const regenerateTitle = () => {
		if (conversationId && !newTitle.isPending)
			newTitle.mutate(tediChatConversationId(workspaceId, conversationId));
	};
	return (
		<div
			className={
				embedded
					? "workspace-chat-header chat-compact-header"
					: "workspace-chat-header"
			}
			data-embedded={embedded || undefined}
		>
			{embedded ? (
				<>
					<ChatSidebarToggle onClick={onOpenList} />
				</>
			) : (
				<Button
					aria-label="All chats"
					onClick={onOpenList}
					size="icon-sm"
					variant="ghost"
				>
					<ArrowLeft aria-hidden />
				</Button>
			)}
			<UnreadBadge count={unreadElsewhere} label="unread in other chats" />
			<ConversationTitle
				key={conversationId ?? "new"}
				fallback={conversationId ? "Chat" : "New chat"}
				onRename={
					conversationId && changeConversation
						? (next) =>
								changeConversation({
									type: "rename_conversation",
									conversationId,
									title: next,
								})
						: null
				}
				title={title}
			/>
			<div className="workspace-chat-header-actions">
				<ConnectionChip client={client} connection={connection} />
				{brief}
				{embedded ? (
					<>
						{conversationId ? <ChatFindButton /> : null}
						<ChatActionsMenu showDetails={!!conversationId}>
							{conversationId && !catchingUp && state.turns.length ? (
								<DropdownMenuItem
									onClick={() =>
										downloadLoadedMessages(
											title ?? "Chat",
											state.turns,
											state.hasEarlier,
										)
									}
								>
									<DownloadSimple aria-hidden />
									Download loaded messages (.md)
								</DropdownMenuItem>
							) : null}
							{conversationId ? (
								<ChatWindowItems
									workspaceId={workspaceId}
									conversationId={conversationId}
									onShare={onShare}
								/>
							) : null}
							{conversationId && changeConversation ? (
								<DropdownMenuItem onClick={regenerateTitle}>
									<Sparkle aria-hidden />
									Regenerate title
								</DropdownMenuItem>
							) : null}
							{conversationId && changeConversation ? (
								<DropdownMenuItem variant="destructive" onClick={onDelete}>
									<Trash aria-hidden />
									Delete chat
								</DropdownMenuItem>
							) : null}
						</ChatActionsMenu>
					</>
				) : conversationId && changeConversation ? (
					<DropdownMenu>
						<DropdownMenuTrigger
							render={
								<Button
									aria-label="Chat actions"
									size="icon-sm"
									variant="ghost"
								>
									<DotsThree aria-hidden />
								</Button>
							}
						/>
						<DropdownMenuContent>
							{onOpenSideChat ? (
								<>
									<DropdownMenuItem onClick={onOpenSideChat}>
										<ChatCircleDots aria-hidden />
										Side chat
									</DropdownMenuItem>
									<DropdownMenuSeparator />
								</>
							) : null}
							<ChatWindowItems
								workspaceId={workspaceId}
								conversationId={conversationId}
								onShare={onShare}
							/>
							<DropdownMenuItem onClick={regenerateTitle}>
								<Sparkle aria-hidden />
								Regenerate title
							</DropdownMenuItem>
							<DropdownMenuItem onClick={onMove}>Move to…</DropdownMenuItem>
							{currentConversation ? (
								<DropdownMenuItem
									onClick={() => {
										const archived = !currentConversation.archivedAt;
										const set = (next: boolean) =>
											changeConversation({
												type: "archive_conversation",
												conversationId,
												archived: next,
											});
										set(archived);
										if (archived) offerUndo("Chat archived", () => set(false));
									}}
								>
									{currentConversation.archivedAt
										? "Restore chat"
										: "Archive chat"}
								</DropdownMenuItem>
							) : null}
							<DropdownMenuItem variant="destructive" onClick={onDelete}>
								<Trash aria-hidden />
								Delete chat
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
			</div>
		</div>
	);
}

/** Share with a guest, and in the desktop app, open the chat in a window. */
function ChatWindowItems({
	workspaceId,
	conversationId,
	onShare,
}: {
	workspaceId: string;
	conversationId: string;
	onShare?: () => void;
}) {
	return (
		<>
			{onShare ? (
				<DropdownMenuItem onClick={onShare}>
					<ShareNetwork aria-hidden />
					Share with guest…
				</DropdownMenuItem>
			) : null}
			{canPopOutChat() ? (
				<DropdownMenuItem
					onClick={() => popOutChat(workspaceId, conversationId)}
				>
					<ArrowSquareOut aria-hidden />
					Pop out into window
				</DropdownMenuItem>
			) : null}
		</>
	);
}

function downloadLoadedMessages(
	title: string,
	turns: readonly ChatTurn[],
	hasEarlier: boolean,
) {
	const messages = turns.flatMap((turn) => [
		{
			id: turn.turnId,
			role: "user" as const,
			content: turn.text,
			createdAt: turn.startedAt,
		},
		...(turn.added ?? []).map((message) => ({
			id: message.messageId,
			role: "user" as const,
			content: message.text,
			createdAt: message.at,
		})),
		...(turn.reply
			? [
					{
						id: `${turn.turnId}:reply`,
						role: "assistant" as const,
						content: turn.reply,
						createdAt: turn.finishedAt ?? turn.startedAt,
					},
				]
			: []),
	]);
	downloadMarkdownFile(
		conversationMarkdownFilename(title),
		conversationToMarkdown(
			title,
			messages,
			hasEarlier
				? "Earlier messages were not loaded and are not included."
				: undefined,
		),
	);
}
