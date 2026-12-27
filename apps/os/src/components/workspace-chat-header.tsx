import {
	ArrowLeft,
	ChatCircleDots,
	DotsThree,
	DownloadSimple,
	Trash,
} from "@phosphor-icons/react";
import type { ReactNode } from "react";
import {
	conversationMarkdownFilename,
	conversationToMarkdown,
	downloadMarkdownFile,
} from "@/lib/conversation-markdown";
import type {
	ConversationChange,
	WorkspaceChatClient,
	WorkspaceChatConnection,
} from "@/lib/workspace-chat-client";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import type { ChatTurn, WorkspaceChatState } from "@/lib/workspace-chat-state";
import { ChatActionsMenu } from "./chat-actions-menu";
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
import { ConversationTitle } from "./workspace-chat-conversations";
import { ConnectionChip } from "./workspace-chat-meta";

export function WorkspaceChatHeader({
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
}: {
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
}) {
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
					aria-label="All conversations"
					onClick={onOpenList}
					size="icon-sm"
					variant="ghost"
				>
					<ArrowLeft aria-hidden />
				</Button>
			)}
			<UnreadBadge
				count={unreadElsewhere}
				label="unread in other conversations"
			/>
			<ConversationTitle
				key={conversationId ?? "new"}
				fallback={conversationId ? "Conversation" : "New conversation"}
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
											title ?? "Conversation",
											state.turns,
											state.hasEarlier,
										)
									}
								>
									<DownloadSimple aria-hidden />
									Download loaded messages (.md)
								</DropdownMenuItem>
							) : null}
							{conversationId && changeConversation ? (
								<DropdownMenuItem variant="destructive" onClick={onDelete}>
									<Trash aria-hidden />
									Delete conversation
								</DropdownMenuItem>
							) : null}
						</ChatActionsMenu>
					</>
				) : conversationId && changeConversation ? (
					<DropdownMenu>
						<DropdownMenuTrigger
							render={
								<Button
									aria-label="Conversation actions"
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
							<DropdownMenuItem onClick={onMove}>Move to…</DropdownMenuItem>
							{currentConversation ? (
								<DropdownMenuItem
									onClick={() =>
										changeConversation({
											type: "archive_conversation",
											conversationId,
											archived: !currentConversation.archivedAt,
										})
									}
								>
									{currentConversation.archivedAt
										? "Restore conversation"
										: "Archive conversation"}
								</DropdownMenuItem>
							) : null}
							<DropdownMenuItem variant="destructive" onClick={onDelete}>
								<Trash aria-hidden />
								Delete conversation
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
			</div>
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
