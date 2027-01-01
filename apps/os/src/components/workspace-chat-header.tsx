import {
	ArrowLeft,
	ArrowSquareIn,
	ArrowSquareOut,
	ArrowsLeftRight,
	ChatCircleDots,
	DownloadSimple,
	Info,
	Repeat,
	ShareNetwork,
	UserPlus,
} from "@phosphor-icons/react";
import { type ReactNode, useEffect } from "react";
import { germanCopy } from "@/shared/os-copy-de";
import {
	BRING_BACK_LABEL,
	canPopOutChat,
	canReturnChat,
	isPoppedOutWindow,
	popOutChat,
	returnChat,
} from "@/lib/desktop-pop-out";
import type {
	ConversationChange,
	WorkspaceChatClient,
	WorkspaceChatConnection,
} from "@/lib/workspace-chat-client";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import { useMediaQuery } from "@/lib/use-media-query";
import { ChatActionsMenu } from "./chat-actions-menu";
import { useChatActions } from "./chat-actions";
import { ChatSidebarToggle } from "./chat-sidebar-toggle";
import { Button } from "./kumo/button";
import {
	ChatActionItems,
	type ConversationAction,
} from "./conversation-list-row";
import { ConversationTitle } from "./conversation-rename-field";
import { useSaveWorkspaceChat } from "./use-save-workspace-chat";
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
	client,
	connection,
	brief,
	changeConversation,
	onOpenList,
	onOpenSideChat,
	onMove,
	running,
	onShare,
	onHandOff,
	onSaveAsTask,
	onOpenDetails,
}: {
	workspaceId: string;
	conversationId: string | null;
	embedded: boolean;
	title: string | null;
	currentConversation: ConversationSummary | undefined;
	unreadElsewhere: number;
	client: WorkspaceChatClient | null;
	connection: WorkspaceChatConnection;
	brief: ReactNode;
	changeConversation: ((change: ConversationChange) => void) | null;
	onOpenList: () => void;
	onOpenSideChat?: () => void;
	onMove: () => void;
	running: boolean;
	/** Absent where this chat cannot be shared with a guest. */
	onShare?: () => void;
	/** Absent where this chat cannot be handed to a teammate. */
	onHandOff?: () => void;
	/** Absent for people who cannot save skills for the team. */
	onSaveAsTask?: () => void;
	/** Absent where the chat page's own menu opens the details. */
	onOpenDetails?: () => void;
}) {
	const queryClient = useQueryClient();
	const saveChat = useSaveWorkspaceChat();
	// A chat's own window is named after the chat in the Window menu.
	useEffect(() => {
		if (title && isPoppedOutWindow()) document.title = title;
	}, [title]);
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
				...(onOpenDetails
					? [
							{
								label: "Chat details",
								icon: <Info aria-hidden />,
								onSelect: onOpenDetails,
							},
						]
					: []),
				...(onOpenSideChat
					? [
							{
								label: germanCopy("Side chat", "Nebenchat"),
								icon: <ChatCircleDots aria-hidden />,
								onSelect: onOpenSideChat,
							},
						]
					: []),
				...(onHandOff
					? [
							{
								label: "Share with teammate…",
								icon: <UserPlus aria-hidden />,
								onSelect: onHandOff,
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
				...(onSaveAsTask
					? [
							{
								label: germanCopy(
									"Save as repeatable task…",
									"Als wiederholbare Aufgabe speichern …",
								),
								icon: <Repeat aria-hidden />,
								disabled: running,
								onSelect: onSaveAsTask,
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
				{
					label: "Download as Markdown",
					icon: <DownloadSimple aria-hidden />,
					onSelect: () =>
						saveChat({ workspaceId, conversationId }, title ?? "Chat"),
				},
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
					aria-label={germanCopy("All chats", "Alle Chats")}
					onClick={onOpenList}
					size="icon-sm"
					variant="ghost"
				>
					<ArrowLeft aria-hidden />
				</Button>
			)}
			<UnreadBadge
				count={unreadElsewhere}
				label={germanCopy(
					"unread in other chats",
					"ungelesen in anderen Chats",
				)}
			/>
			<ConversationTitle
				key={conversationId ?? "new"}
				fallback={
					conversationId ? "Chat" : germanCopy("New chat", "Neuer Chat")
				}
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
				{conversationId && canReturnChat() ? (
					<Button
						aria-label={BRING_BACK_LABEL}
						onClick={() => returnChat(workspaceId, conversationId)}
						size="icon-sm"
						title={BRING_BACK_LABEL}
						variant="ghost"
					>
						<ArrowSquareIn aria-hidden />
					</Button>
				) : null}
				{embedded || actions.length || brief ? (
					<ChatActionsMenu
						catchUp={!!brief}
						showDetails={embedded && !!conversationId}
					>
						{actions.length ? <ChatActionItems actions={actions} /> : null}
					</ChatActionsMenu>
				) : null}
			</div>
			{chatActions.dialogs}
		</div>
	);
}
