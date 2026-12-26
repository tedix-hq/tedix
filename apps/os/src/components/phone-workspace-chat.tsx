import { useEffect, useMemo, useState } from "react";
import { CanvasPaneSwitcher } from "@/components/canvas-pane-switcher";
import { WorkspaceChat } from "@/components/workspace-chat";
import type { CaughtUpChat } from "./use-workspace-chat-scroll";
import { persistCanvasPhonePane } from "@/lib/canvas-phone-pane";
import { useWorkspaceUnread } from "@/lib/workspace-unread";
import { useWorkspaceViewOnly } from "@/lib/workspace-view-only";

export function PhoneWorkspaceChat({
	workspaceId,
	conversationId,
	chatApproval,
	onConversationChange,
	onOpenWorkspace,
	onOpenFiles,
	onOpenAgents,
}: {
	workspaceId: string;
	conversationId: string | null;
	chatApproval?: string;
	onConversationChange: (conversationId: string | null) => void;
	onOpenWorkspace: () => void;
	/** The Files tab: the workspace's list of files. */
	onOpenFiles: () => void;
	/** Opens the workspace's Agents view, which lists the runs agents started. */
	onOpenAgents: () => void;
}) {
	const [listOpen, setListOpen] = useState(false);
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
	useEffect(() => {
		persistCanvasPhonePane(window.localStorage, workspaceId, "chat");
	}, [workspaceId]);
	return (
		<div className="flex h-full min-h-0 w-full min-w-0 flex-col bg-kumo-base">
			<WorkspaceChat
				autoFocusComposer
				conversationId={conversationId}
				firstUnread={firstUnread}
				chatApproval={chatApproval}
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
				viewOnly={viewOnly}
				workspaceId={workspaceId}
			/>
			<CanvasPaneSwitcher
				onChange={(tab) => {
					if (tab === "files") onOpenFiles();
				}}
				tab="chat"
			/>
		</div>
	);
}
