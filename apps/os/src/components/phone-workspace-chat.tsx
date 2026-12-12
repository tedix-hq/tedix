import { useEffect, useState } from "react";
import { CanvasPaneSwitcher } from "@/components/canvas-pane-switcher";
import { WorkspaceChat } from "@/components/workspace-chat";
import { persistCanvasPhonePane } from "@/lib/canvas-phone-pane";
import { useWorkspaceUnread } from "@/lib/workspace-unread";
import { useWorkspaceViewOnly } from "@/lib/workspace-view-only";

export function PhoneWorkspaceChat({
	workspaceId,
	conversationId,
	onConversationChange,
	onOpenWorkspace,
	onOpenFiles,
	onOpenAgents,
}: {
	workspaceId: string;
	conversationId: string | null;
	onConversationChange: (conversationId: string | null) => void;
	onOpenWorkspace: () => void;
	/** The Files tab: the workspace's list of files. */
	onOpenFiles: () => void;
	/** Opens the workspace's Agents view, which lists the runs agents started. */
	onOpenAgents: () => void;
}) {
	const [listOpen, setListOpen] = useState(false);
	const viewOnly = useWorkspaceViewOnly(workspaceId);
	const { firstUnread } = useWorkspaceUnread(workspaceId, {
		viewing: { conversationId: listOpen ? null : conversationId },
	});
	useEffect(() => {
		persistCanvasPhonePane(window.localStorage, workspaceId, "chat");
	}, [workspaceId]);
	return (
		<div className="flex h-full min-h-0 w-full min-w-0 flex-col bg-kumo-base">
			<WorkspaceChat
				autoFocusComposer
				conversationId={conversationId}
				firstUnread={firstUnread}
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
