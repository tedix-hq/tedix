import { CanvasStagePending } from "@/routes/-pending";
import { ChatOutputLinkContext } from "@/components/chat-markdown";
import { WorkspaceChat, type CaughtUpChat } from "@/components/workspace-chat";
import { WORKSPACE_CHAT_PANE_ID } from "./canvas-layout-state";
import type { CanvasSearch, CanvasMobilePane } from "@/lib/canvas-search";
import type {
	RefObject,
	SetStateAction,
	Dispatch,
	ContextType,
	ComponentProps,
} from "react";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import type { useWorkspaceUnread } from "@/lib/workspace-unread";

export function CanvasChatColumn({
	canvasSearch,
	chatPaneRef,
	activeConversationId,
	setActiveConversationId,
	stagedPreviewTarget,
	onStagedPreviewChange,
	registerWidgetFollowUp,
	conversationListOpen,
	setConversationListOpen,
	setChatConversations,
	writeCanvasSearch,
	workspaceId,
	chatViewOnly,
	reportChatActivity,
	chatOutputLinks,
	showCanvasResources,
	showPane,
	simpleMode,
	conversationPane,
	chatHidden,
	setCaughtUpChat,
	firstUnread,
	unreadByConversation,
	chatNotifications,
}: {
	canvasSearch: CanvasSearch;
	chatPaneRef: RefObject<HTMLElement | null>;
	activeConversationId: string | null;
	setActiveConversationId: Dispatch<SetStateAction<string | null>>;
	stagedPreviewTarget: HTMLDivElement | null;
	onStagedPreviewChange: (close: (() => void) | null) => void;
	registerWidgetFollowUp: (send: (content: string) => void) => void;
	conversationListOpen: boolean;
	setConversationListOpen: Dispatch<SetStateAction<boolean>>;
	setChatConversations: Dispatch<
		SetStateAction<readonly ConversationSummary[]>
	>;
	writeCanvasSearch: (next: CanvasSearch, replace?: boolean) => void;
	workspaceId: string | null;
	chatViewOnly: boolean;
	reportChatActivity: () => void;
	chatOutputLinks: ContextType<typeof ChatOutputLinkContext>;
	showCanvasResources: () => void;
	showPane: (pane: CanvasMobilePane) => void;
	simpleMode: boolean;
	conversationPane: CanvasMobilePane | undefined;
	chatHidden: boolean;
	setCaughtUpChat: Dispatch<SetStateAction<CaughtUpChat | null>>;
	firstUnread: ReturnType<typeof useWorkspaceUnread>["firstUnread"];
	unreadByConversation: Map<string, number>;
	chatNotifications: ComponentProps<typeof WorkspaceChat>["chatNotifications"];
}) {
	return (
		<aside
			aria-hidden={chatHidden || undefined}
			aria-label="Workspace chat"
			className="canvas-chat-pane"
			data-simple-mode={simpleMode}
			id={WORKSPACE_CHAT_PANE_ID}
			inert={chatHidden}
			ref={chatPaneRef}
		>
			<ChatOutputLinkContext.Provider value={chatOutputLinks}>
				{workspaceId === null ? (
					<CanvasStagePending />
				) : (
					<WorkspaceChat
						autoFocusComposer={simpleMode}
						onBrowseResources={showCanvasResources}
						stagedPreviewTarget={stagedPreviewTarget}
						onStagedPreviewChange={onStagedPreviewChange}
						conversationId={activeConversationId}
						listOpen={conversationListOpen}
						onConversationCreated={(conversationId) => {
							setActiveConversationId(conversationId);
							setConversationListOpen(false);
							writeCanvasSearch({
								...canvasSearch,
								conversation: conversationId,
								pane: conversationPane,
							});
						}}
						onOpenList={() => setConversationListOpen(true)}
						onSelectConversation={(conversationId) => {
							setActiveConversationId(conversationId);
							setConversationListOpen(false);
							writeCanvasSearch({
								...canvasSearch,
								conversation: conversationId ?? undefined,
								pane: conversationPane,
							});
						}}
						onSendMessageReady={registerWidgetFollowUp}
						onActivity={reportChatActivity}
						onConversations={setChatConversations}
						onOpenAgents={() => showPane("agents")}
						unreadByConversation={unreadByConversation}
						firstUnread={firstUnread}
						onCaughtUp={setCaughtUpChat}
						chatNotifications={chatNotifications}
						viewOnly={chatViewOnly}
						workspaceId={workspaceId}
					/>
				)}
			</ChatOutputLinkContext.Provider>
		</aside>
	);
}
