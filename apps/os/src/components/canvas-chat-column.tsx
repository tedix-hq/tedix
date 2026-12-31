import { CanvasStagePending } from "@/routes/-pending";
import { ChatOutputLinkContext } from "@/components/chat-markdown-links";
import type { WorkspaceChat } from "@/components/workspace-chat";
import { afterFileArrived } from "@/lib/after-file-arrived";
import type { CaughtUpChat } from "./use-workspace-chat-scroll";
import { WORKSPACE_CHAT_PANE_ID } from "./canvas-layout-state";
import type { CanvasSearch, CanvasMobilePane } from "@/lib/canvas-search";
import {
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type RefObject,
	type SetStateAction,
	type Dispatch,
	type ContextType,
	type ComponentProps,
} from "react";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import {
	setChatNotifications,
	useWorkspaceUnread,
} from "@/lib/workspace-unread";
import type { QueryClient } from "@tanstack/react-query";
import type { useCanvasWorkspaceData } from "./use-canvas-workspace-data";
import type { useWorkspacePresence } from "@/lib/workspace-presence";

const loadChat = async () => ({
	default: (await import("@/components/workspace-chat")).WorkspaceChat,
});
const Chat = lazy(loadChat);
// Beside a file that a link opened, the chat gives way to the file.
const ChatAfterFile = lazy(() => afterFileArrived().then(loadChat));

export function useCanvasChatState(requestedConversation: string | undefined) {
	const chatPaneRef = useRef<HTMLElement>(null);
	const [chatFocusRequest, setChatFocusRequest] = useState(0);
	useEffect(() => {
		if (chatFocusRequest === 0) return;
		const target =
			chatPaneRef.current?.querySelector<HTMLElement>(
				"textarea:not([disabled])",
			) ??
			document.querySelector<HTMLElement>(
				".workspace-outputs-row[data-selected]",
			);
		target?.focus();
	}, [chatFocusRequest]);
	const [activeConversationId, setActiveConversationId] = useState<
		string | null
	>(requestedConversation ?? null);
	const widgetFollowUpRef = useRef<((content: string) => void) | null>(null);
	const registerWidgetFollowUp = useCallback(
		(send: (content: string) => void) => {
			widgetFollowUpRef.current = send;
		},
		[],
	);
	const sendWidgetFollowUp = useCallback((message: string) => {
		widgetFollowUpRef.current?.(message);
	}, []);
	const [conversationListOpen, setConversationListOpen] = useState(
		requestedConversation === undefined,
	);
	// Every conversation the workspace chat knows; the Agents view reads the
	// ones an agent started from here instead of asking for them again.
	const [chatConversations, setChatConversations] = useState<
		readonly ConversationSummary[]
	>([]);
	useEffect(() => {
		if (!requestedConversation) return;
		setActiveConversationId(requestedConversation);
		setConversationListOpen(false);
	}, [requestedConversation]);
	const [chatAt, setChatAt] = useState(0);
	const reportChatActivity = useCallback(() => setChatAt(Date.now()), []);
	// The open conversation has a turn working; a bar across the top says so.
	const agentWorking =
		activeConversationId !== null &&
		chatConversations.some(
			(conversation) =>
				conversation.id === activeConversationId && conversation.running,
		);
	return {
		chatPaneRef,
		setChatFocusRequest,
		activeConversationId,
		setActiveConversationId,
		registerWidgetFollowUp,
		sendWidgetFollowUp,
		conversationListOpen,
		setConversationListOpen,
		chatConversations,
		setChatConversations,
		chatAt,
		reportChatActivity,
		agentWorking,
	};
}

export function useCanvasUnread({
	queryClient,
	workspaceId,
	chatAt,
	workspaceParticipants,
	chatHidden,
	conversationListOpen,
	activeConversationId,
	openOutputId,
	narrow,
	mobilePane,
}: {
	queryClient: QueryClient;
	workspaceId: string | null;
	chatAt: number;
	workspaceParticipants: ReturnType<typeof useWorkspacePresence>;
	chatHidden: boolean;
	conversationListOpen: boolean;
	activeConversationId: string | null;
	/** The file on screen, read directly or in its editor. */
	openOutputId: string | null;
	narrow: boolean;
	mobilePane: CanvasMobilePane;
}) {
	// Unread chat and files for this workspace. It is re-read when this tab or
	// another person's tab reports chat activity, and when a file is saved.
	const peerChatAt = workspaceParticipants.reduce(
		(latest, participant) =>
			Math.max(latest, participant.location?.chatAt ?? 0),
		0,
	);
	const [caughtUpChat, setCaughtUpChat] = useState<CaughtUpChat | null>(null);
	const { unread, firstUnread } = useWorkspaceUnread(workspaceId ?? "", {
		enabled: workspaceId !== null,
		signal: `${chatAt}:${peerChatAt}`,
		viewing: {
			conversationId:
				chatHidden || conversationListOpen ? null : activeConversationId,
			chatCaughtUp:
				caughtUpChat !== null &&
				caughtUpChat.workspaceId === workspaceId &&
				caughtUpChat.conversationId === activeConversationId,
			outputId: !narrow || mobilePane === "workpiece" ? openOutputId : null,
		},
	});
	const unreadFiles = useMemo(
		() => new Set(unread?.fileIds ?? []),
		[unread?.fileIds],
	);
	const unreadByConversation = useMemo(
		() =>
			new Map(
				(unread?.conversations ?? []).map((entry) => [
					entry.conversationId,
					entry.count,
				]),
			),
		[unread?.conversations],
	);
	const chatNotifications = useMemo(
		() =>
			workspaceId && unread
				? {
						on: new Set(unread.notifyingConversationIds),
						set: (conversationId: string, on: boolean) =>
							setChatNotifications(queryClient, {
								workspaceId,
								conversationId,
								on,
							}),
					}
				: undefined,
		[queryClient, unread, workspaceId],
	);
	return {
		unread,
		firstUnread,
		unreadFiles,
		unreadByConversation,
		chatNotifications,
		setCaughtUpChat,
	};
}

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
	onStartSideChat,
	onOpenSideChat,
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
	onStartSideChat: ComponentProps<typeof WorkspaceChat>["onStartSideChat"];
	onOpenSideChat: (() => void) | undefined;
}) {
	const [Body] = useState(() =>
		canvasSearch.workpiece ? ChatAfterFile : Chat,
	);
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
					<Suspense fallback={<CanvasStagePending />}>
						<Body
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
									chatApproval: undefined,
									chatDetails: undefined,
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
									chatApproval: undefined,
									chatDetails: undefined,
									pane: conversationPane,
								});
							}}
							onSendMessageReady={registerWidgetFollowUp}
							onActivity={reportChatActivity}
							onConversations={setChatConversations}
							onOpenAgents={() => showPane("agents")}
							unreadByConversation={unreadByConversation}
							firstUnread={firstUnread}
							chatApproval={
								activeConversationId === canvasSearch.conversation
									? canvasSearch.chatApproval
									: undefined
							}
							onDismissLinkedDetails={
								activeConversationId === canvasSearch.conversation &&
								canvasSearch.chatDetails
									? () =>
											writeCanvasSearch(
												{ ...canvasSearch, chatDetails: undefined },
												true,
											)
									: undefined
							}
							onCaughtUp={setCaughtUpChat}
							chatNotifications={chatNotifications}
							onStartSideChat={onStartSideChat}
							onOpenSideChat={onOpenSideChat}
							viewOnly={chatViewOnly}
							workspaceId={workspaceId}
						/>
					</Suspense>
				)}
			</ChatOutputLinkContext.Provider>
		</aside>
	);
}
