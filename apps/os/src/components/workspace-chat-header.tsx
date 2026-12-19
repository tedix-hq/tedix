import { ArrowLeft, DotsThree, Trash } from "@phosphor-icons/react";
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
import { ChatDetailsButton } from "./chat-details";
import { ChatFindButton } from "./chat-find";
import { ChatSidebarToggle } from "./chat-sidebar-toggle";
import { Button } from "./kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "./kumo/dropdown-menu";
import { WithTooltip } from "./kumo/tooltip";
import { UnreadBadge } from "./unread-badge";
import { WorkspaceChatBrief } from "./workspace-chat-brief";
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
	canWrite,
	ask,
	changeConversation,
	onOpenList,
	onSelectConversation,
	onFreshChat,
	onMove,
	onDelete,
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
	canWrite: boolean;
	ask?: (request: string) => string | undefined;
	changeConversation: ((change: ConversationChange) => void) | null;
	onOpenList: () => void;
	onSelectConversation: (id: string | null) => void;
	onFreshChat?: () => void;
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
					<span className="chat-header-context">Workspace /</span>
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
			<ConnectionChip client={client} connection={connection} />
			<WorkspaceChatBrief
				key={JSON.stringify([workspaceId, conversationId])}
				workspaceId={workspaceId}
				state={state}
				conversationId={conversationId}
				select={onSelectConversation}
				onFreshChat={onFreshChat ?? (() => onSelectConversation(null))}
				freshChatDisabled={Boolean(onFreshChat) && catchingUp}
				ask={ask}
				canWrite={canWrite}
			/>
			{embedded ? (
				<>
					{conversationId ? <ChatFindButton /> : null}
					{conversationId ? <ChatDetailsButton /> : null}
					<ChatActionsMenu>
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
								Download loaded messages as Markdown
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
					</DropdownMenuContent>
				</DropdownMenu>
			) : null}
			{!embedded && conversationId && changeConversation ? (
				<WithTooltip label="Delete conversation">
					<Button
						aria-label="Delete conversation"
						onClick={onDelete}
						size="icon-sm"
						variant="ghost"
					>
						<Trash aria-hidden />
					</Button>
				</WithTooltip>
			) : null}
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
