import type { QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { CanvasSearch, CanvasWorkpieceMode } from "@/lib/canvas-search";
import { hostWorkspaceChatDrafts } from "@/lib/workspace-chat-draft-handoff";
import { usePushConversation } from "@/lib/use-push-conversation";
import type { useWorkspacePresence } from "@/lib/workspace-presence";
import { useCanvasUnread, type useCanvasChatState } from "./canvas-chat-column";
import type { useCanvasDocuments } from "./use-canvas-documents";
import type {
	useCanvasLayoutState,
	useCanvasStageLayout,
} from "./use-canvas-layout";
import type { useCanvasStageState } from "./use-canvas-stage-state";
import type { useCanvasWorkspaceData } from "./use-canvas-workspace-data";

export function useCanvasPageChat({
	queryClient,
	canvasSearch,
	writeCanvasSearch,
	workspaceParticipants,
	chatState,
	layout,
	stage,
	data,
	stageLayout,
	documents,
}: {
	queryClient: QueryClient;
	canvasSearch: CanvasSearch;
	writeCanvasSearch: (next: CanvasSearch, replace?: boolean) => void;
	workspaceParticipants: ReturnType<typeof useWorkspacePresence>;
	chatState: ReturnType<typeof useCanvasChatState>;
	layout: ReturnType<typeof useCanvasLayoutState>;
	stage: ReturnType<typeof useCanvasStageState>;
	data: ReturnType<typeof useCanvasWorkspaceData>;
	stageLayout: ReturnType<typeof useCanvasStageLayout>;
	documents: ReturnType<typeof useCanvasDocuments>;
}) {
	const {
		chatPaneRef,
		activeConversationId,
		setActiveConversationId,
		registerWidgetFollowUp,
		conversationListOpen,
		setConversationListOpen,
		setChatConversations,
		chatAt,
		reportChatActivity,
	} = chatState;
	const {
		setFocusMode,
		setChatCollapsed,
		mobilePane,
		setMobilePane,
		narrow,
		setResourceRailOpen,
		setTransitionEnabled,
	} = layout;
	const { selectedDoc, stagedPreviewTarget, onStagedPreviewChange } = stage;
	const { workspaceId, chatViewOnly, selectedOutput } = data;
	const { showCanvasResources, showPane, simpleMode, chatHidden } = stageLayout;
	const { selectGadget, openChatOutput } = documents;

	// While this workspace is on screen, chat notifications for it are not sent.
	const pushVisibilityRef = usePushConversation(
		workspaceId ? `workspace:${workspaceId}` : null,
	);
	// Another pane handing text to the chat (an app's errors) shows the chat
	// with its message box, without changing the saved choice. Someone who
	// can only view the workspace has no message box to hand it to.
	useEffect(() => {
		if (workspaceId === null || chatViewOnly) return;
		return hostWorkspaceChatDrafts(workspaceId, () => {
			setFocusMode(false);
			setChatCollapsed(false);
			setConversationListOpen(false);
			setMobilePane("chat");
		});
	}, [workspaceId, chatViewOnly]);
	// The chat opens an app it created the same way the stage opens an editor.
	const chatOutputLinks = {
		openOutput: (outputId: string) => void openChatOutput(outputId, true),
		openEditor: (gadgetId: string, mode?: CanvasWorkpieceMode) =>
			void selectGadget(gadgetId, mode),
	};
	const stageOutputLinks = chatOutputLinks;
	/** A run in the Agents view: its conversation opens in the chat. */
	const openAgentRun = (conversationId: string) => {
		setTransitionEnabled(true);
		setActiveConversationId(conversationId);
		setConversationListOpen(false);
		setChatCollapsed(false);
		if (narrow) {
			setMobilePane("chat");
			setResourceRailOpen(false);
		}
		writeCanvasSearch({
			...canvasSearch,
			conversation: conversationId,
			pane: narrow ? "chat" : canvasSearch.pane,
		});
	};
	/**
	 * `pane` is a mobile/override param. A conversation change writes it only
	 * when a workpiece is open — there the URL reconciliation would otherwise
	 * flip the phone back to the workpiece — and never on a document-less
	 * workspace, where an explicit pane would end the chat-first layout.
	 */
	const conversationPane = selectedDoc ? "chat" : canvasSearch.pane;
	const {
		unread,
		firstUnread,
		unreadFiles,
		unreadByConversation,
		chatNotifications,
		setCaughtUpChat,
	} = useCanvasUnread({
		queryClient,
		workspaceId,
		chatAt,
		workspaceParticipants,
		chatHidden,
		conversationListOpen,
		activeConversationId,
		selectedOutput,
		narrow,
		mobilePane,
	});
	return {
		unread,
		unreadFiles,
		pushVisibilityRef,
		stageOutputLinks,
		openAgentRun,
		chat: {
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
		},
	};
}
