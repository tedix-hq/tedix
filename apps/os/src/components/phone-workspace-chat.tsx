import { useEffect, useMemo, useState } from "react";
import { CanvasPaneSwitcher } from "@/components/canvas-pane-switcher";
import { WorkspaceChat } from "@/components/workspace-chat";
import { ChatSideChat } from "./chat-side-chat";
import { useWorkspaceSideChat } from "./use-workspace-side-chat";
import type { CaughtUpChat } from "./use-workspace-chat-scroll";
import { persistCanvasPhonePane } from "@/lib/canvas-phone-pane";
import { useOpenCommandPalette } from "@/lib/os-command-palette-context";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import { useWorkspaceUnread } from "@/lib/workspace-unread";
import { useWorkspaceViewOnly } from "@/lib/workspace-view-only";
import { useChatRail } from "./chat-rail";
import { ChatBrowserPanelContext } from "./chat-reading-context";

export function PhoneWorkspaceChat({
	workspaceId,
	conversationId,
	chatApproval,
	onDismissLinkedDetails,
	onConversationChange,
	onOpenWorkspace,
	onOpenFiles,
	onOpenAgents,
}: {
	workspaceId: string;
	conversationId: string | null;
	chatApproval?: string;
	onDismissLinkedDetails?: () => void;
	onConversationChange: (conversationId: string | null) => void;
	onOpenWorkspace: () => void;
	/** The Files tab: the workspace's list of files. */
	onOpenFiles: () => void;
	/** Opens the workspace's Agents view, which lists the runs agents started. */
	onOpenAgents: () => void;
}) {
	const [listOpen, setListOpen] = useState(false);
	const openSearch = useOpenCommandPalette();
	const [caughtUpChat, setCaughtUpChat] = useState<CaughtUpChat | null>(null);
	const viewOnly = useWorkspaceViewOnly(workspaceId);
	const { firstUnread, unread } = useWorkspaceUnread(workspaceId, {
		viewing: {
			conversationId: listOpen ? null : conversationId,
			chatCaughtUp:
				caughtUpChat !== null &&
				caughtUpChat.workspaceId === workspaceId &&
				caughtUpChat.conversationId === conversationId,
		},
	});
	const unreadByConversation = useMemo(
		() =>
			new Map(
				(unread?.conversations ?? []).map(({ conversationId, count }) => [
					conversationId,
					count,
				]),
			),
		[unread?.conversations],
	);
	const [conversations, setConversations] = useState<
		readonly ConversationSummary[]
	>([]);
	const rail = useChatRail({
		desktop: false,
		room: null,
		cloudBrowser:
			!listOpen &&
			!viewOnly &&
			conversationId &&
			conversations.some((row) => row.id === conversationId && row.tediId)
				? { workspaceId, conversationId }
				: null,
	});
	const side = useWorkspaceSideChat({
		workspaceId,
		conversationId,
		conversations,
	});
	useEffect(() => {
		persistCanvasPhonePane(window.localStorage, workspaceId, "chat");
	}, [workspaceId]);
	return (
		<div className="flex h-full min-h-0 w-full min-w-0 flex-col bg-kumo-base">
			<ChatBrowserPanelContext.Provider value={rail.presentBrowser}>
				<WorkspaceChat
					autoFocusComposer
					conversationId={conversationId}
					firstUnread={firstUnread}
					chatApproval={chatApproval}
					onDismissLinkedDetails={onDismissLinkedDetails}
					unreadByConversation={unreadByConversation}
					onCaughtUp={setCaughtUpChat}
					listOpen={listOpen}
					onBrowseResources={onOpenWorkspace}
					onConversationCreated={(next) => {
						setListOpen(false);
						onConversationChange(next);
					}}
					onOpenAgents={onOpenAgents}
					onOpenList={() => setListOpen(true)}
					onSelectConversation={(next) => {
						setListOpen(false);
						onConversationChange(next);
					}}
					onStartSideChat={side.startSideChat}
					onOpenSideChat={side.openSideChat}
					onConversations={setConversations}
					viewOnly={viewOnly}
					workspaceId={workspaceId}
				/>
			</ChatBrowserPanelContext.Provider>
			{rail.panel}
			{side.session && side.request > 0 ? (
				<ChatSideChat
					key={side.session.id}
					{...side.body}
					session={side.session}
					open={side.open}
				/>
			) : null}
			<CanvasPaneSwitcher
				onChange={(tab) => {
					if (tab === "files") onOpenFiles();
				}}
				onOpenSearch={openSearch ?? undefined}
				tab="chat"
			/>
		</div>
	);
}
