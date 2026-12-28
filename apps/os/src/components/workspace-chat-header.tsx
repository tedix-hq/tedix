import {
	ArrowLeft,
	ArrowSquareOut,
	ArrowsLeftRight,
	ChatCircleDots,
	DownloadSimple,
	ShareNetwork,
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
import { useChatActions } from "./chat-actions";
import { ChatFindButton } from "./chat-find";
import { ChatSidebarToggle } from "./chat-sidebar-toggle";
import { Button } from "./kumo/button";
import {
	ChatActionItems,
	type ConversationAction,
} from "./conversation-list-row";
import { ConversationTitle } from "./conversation-rename-field";
import { UnreadBadge } from "./unread-badge";
import { useQueryClient } from "@tanstack/react-query";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { osQuery } from "@/lib/os-query-options";
import { TITLE_LIMIT } from "./workspace-chat-conversations";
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
	running,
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
	running: boolean;
	/** Absent where this chat cannot be shared with a guest. */
	onShare?: () => void;
}) {
	const queryClient = useQueryClient();
	const chatActions = useChatActions({
		shared: true,
		run: (id, change) => {
			if (change.type === "archive")
				changeConversation?.({
					type: "archive_conversation",
					conversationId: id,
					archived: change.archived,
				});
			else if (change.type === "delete")
				changeConversation?.({
					type: "delete_conversation",
					conversationId: id,
				});
		},
		onNewTitle: () =>
			void queryClient.invalidateQueries({
				queryKey: osQuery.workspaceUnread.recentChats.key(),
			}),
	});
	const actions: ConversationAction[] = conversationId
		? [
				...(onOpenSideChat
					? [
							{
								label: "Side chat",
								icon: <ChatCircleDots aria-hidden />,
								onSelect: onOpenSideChat,
							},
						]
					: []),
				...(onShare
					? [
							{
								label: "Share with guest…",
								icon: <ShareNetwork aria-hidden />,
								onSelect: onShare,
							},
						]
					: []),
				...(canPopOutChat()
					? [
							{
								label: "Pop out into window",
								icon: <ArrowSquareOut aria-hidden />,
								onSelect: () => popOutChat(workspaceId, conversationId),
							},
						]
					: []),
				...(!catchingUp && state.turns.length
					? [
							{
								label: "Download loaded messages (.md)",
								icon: <DownloadSimple aria-hidden />,
								onSelect: () =>
									downloadLoadedMessages(
										title ?? "Chat",
										state.turns,
										state.hasEarlier,
									),
							},
						]
					: []),
				...(changeConversation
					? chatActions.actions(
							[
								{
									id: conversationId,
									fullId: tediChatConversationId(workspaceId, conversationId),
									title: title ?? "Chat",
									archived: !!currentConversation?.archivedAt,
									running,
								},
							],
							{
								extra: [
									{
										label: "Move to…",
										icon: <ArrowsLeftRight aria-hidden />,
										disabled: running,
										onSelect: onMove,
									},
								],
							},
						)
					: []),
			]
		: [];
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
				<ChatSidebarToggle onClick={onOpenList} />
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
				maxLength={TITLE_LIMIT}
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
				{embedded && conversationId ? <ChatFindButton /> : null}
				{embedded || actions.length ? (
					<ChatActionsMenu showDetails={embedded && !!conversationId}>
						{actions.length ? <ChatActionItems actions={actions} /> : null}
					</ChatActionsMenu>
				) : null}
			</div>
			{chatActions.dialogs}
		</div>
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
