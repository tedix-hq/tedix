import { germanCopy } from "@/shared/os-copy-de";
import { useOsLocale } from "@/lib/use-os-locale";
import "./canvas-page.css";
import "./output-views.css";
import { lazy, Suspense, type CSSProperties } from "react";
import { AppRuntimeDraftProvider } from "@/components/app-runtime-draft-store";
import { ChatOutputLinkContext } from "@/components/chat-markdown-links";
import { LoadError } from "@/components/kumo/alert";
import { Page } from "@/components/kumo/page";
import { Progress } from "@/components/kumo/progress";
import { UnreadFilesContext } from "@/components/unread-badge";
import {
	WORKSPACE_OUTPUTS_PANEL_ID,
	WorkspaceOutputsPanel,
} from "@/components/workspace-outputs-panel";
import { WorkspaceShareDialog } from "@/components/workspace-dialogs-on-open";
import { WorkspaceChatFocusProvider } from "@/lib/workspace-chat-focus";
import { CanvasAddSourceDialog } from "./canvas-add-source-dialog";
import { CanvasChatColumn } from "./canvas-chat-column";
import { CanvasPaneSwitcher, canvasPhoneTab } from "./canvas-pane-switcher";
import { CanvasStagePane } from "./canvas-stage-pane";
import {
	ChatBrowserPanelContext,
	ChatRailContext,
} from "./chat-reading-context";
import { CanvasHeader } from "./canvas-workspace-header";
import {
	NoPersonBrowserChat,
	PersonBrowserChat,
	PersonBrowserWorkspace,
} from "./person-browser-tabs";
import { MiniPlayerPanelContext } from "./desktop-browser-mini";
import { WORKSPACE_WORKBENCH_ID } from "./canvas-layout-state";
import { useCanvasPageState } from "./use-canvas-page-state";

const ChatSideChat = lazy(async () => ({
	default: (await import("./chat-side-chat")).ChatSideChat,
}));
const OsCommandPalette = lazy(async () => ({
	default: (await import("@/components/os-command-palette")).OsCommandPalette,
}));

export function CanvasPage({
	workspaceId: requestedWorkspaceId,
}: {
	workspaceId: string;
}) {
	useOsLocale();
	const {
		workspaceId,
		selectedWorkspace,
		activeAppId,
		unread,
		unreadFiles,
		pushVisibilityRef,
		agentWorking,
		filesVisible,
		filesCover,
		filesPanel,
		sidePanel,
		visibleMobilePane,
		showPane,
		surface,
		header,
		chat,
		stage,
		files,
		addSource,
		focusShareOpen,
		setFocusShareOpen,
		selectedShareItem,
		openPalette,
		palette,
		rail,
		sideChatSheet,
	} = useCanvasPageState(requestedWorkspaceId);

	// Without the first read there is no chat or side panel to offer recovery.
	const { workspaceDetail } = stage;
	if (workspaceDetail.isError && !workspaceDetail.data) {
		return (
			<Page>
				<LoadError
					title={germanCopy(
						"Workspace is unavailable",
						"Arbeitsbereich ist nicht verfügbar",
					)}
					error={workspaceDetail.error}
					onRetry={() => void workspaceDetail.refetch()}
					retrying={workspaceDetail.isFetching}
				/>
			</Page>
		);
	}

	// Until the list names the chat, its tedi is unknown, not the default one.
	const openConversation = chat.conversationListOpen
		? undefined
		: stage.chatConversations.find(
				({ id }) => id === header.activeConversationId,
			);

	const personShown =
		stage.stageOpen &&
		stage.canvasView === "person-browser" &&
		(!stage.narrow || visibleMobilePane === "person-browser");

	return (
		<AppRuntimeDraftProvider scope={workspaceId ?? "none"}>
			<WorkspaceChatFocusProvider scope={workspaceId} activeAppId={activeAppId}>
				{/* Kept app previews render through portals and need these links too. */}
				<ChatOutputLinkContext.Provider value={chat.chatOutputLinks}>
					<UnreadFilesContext.Provider value={unreadFiles}>
						<Page
							fullHeight
							width="bleed"
							className="canvas-surface"
							data-chat-escape-layer={
								stage.stageOpen || filesVisible || surface["data-canvas-focus"]
									? ""
									: undefined
							}
							{...surface}
						>
							<CanvasHeader {...header} panel={stage.panel} />
							{workspaceId ? (
								<PersonBrowserWorkspace workspaceId={workspaceId} />
							) : null}
							{workspaceId && openConversation ? (
								<PersonBrowserChat
									workspaceId={workspaceId}
									conversationId={openConversation.id}
									tediId={openConversation.tediId ?? null}
								/>
							) : workspaceId &&
							  !header.activeConversationId &&
							  !chat.conversationListOpen ? (
								<NoPersonBrowserChat />
							) : null}
							<div
								className="canvas-workbench min-w-0"
								data-files-cover={filesCover ? "" : undefined}
								id={WORKSPACE_WORKBENCH_ID}
								style={
									{
										"--canvas-files-width": `${filesPanel.width}px`,
									} as CSSProperties
								}
							>
								{agentWorking ? (
									<Progress
										aria-label={germanCopy(
											"The agent is working",
											"Der Agent arbeitet",
										)}
										className="canvas-working-bar"
										value={null}
									/>
								) : null}
								<CanvasAddSourceDialog {...addSource} />
								{/* In view whenever this workspace is, whichever pane shows. */}
								<div
									aria-hidden
									className="pointer-events-none absolute size-px"
									ref={pushVisibilityRef}
								/>
								<ChatRailContext.Provider value={rail}>
									<MiniPlayerPanelContext.Provider
										value={{
											open: stage.narrow ? personShown : stage.stageOpen,
											showsPerson: personShown,
											showPerson: () => stage.panel.onSelect("person-browser"),
											showsAgent: false,
											showAgent: null,
										}}
									>
										<ChatBrowserPanelContext.Provider
											value={stage.panel.presentBrowser}
										>
											<CanvasChatColumn {...chat} />
										</ChatBrowserPanelContext.Provider>
									</MiniPlayerPanelContext.Provider>
								</ChatRailContext.Provider>
								{/* Stays in place while the pane is closed, so its width can animate. */}
								<div
									{...sidePanel.separator}
									aria-label={germanCopy(
										"Resize side panel",
										"Größe der Seitenleiste ändern",
									)}
									className="canvas-chat-resizer"
								/>
								<CanvasStagePane {...stage} />
								<div
									{...filesPanel.separator}
									aria-controls={
										filesVisible ? WORKSPACE_OUTPUTS_PANEL_ID : undefined
									}
									aria-label={germanCopy(
										"Resize files panel",
										"Größe des Dateibereichs ändern",
									)}
									className="canvas-files-resizer"
									hidden={!filesVisible || filesCover}
								/>
								{files ? <WorkspaceOutputsPanel {...files} /> : null}
							</div>
							{/* A phone shows one pane at a time and switches at the bottom, where
							    the thumb is. Files holds the list and whatever opens from it. */}
							<CanvasPaneSwitcher
								onChange={showPane}
								onOpenSearch={openPalette}
								tab={canvasPhoneTab(visibleMobilePane)}
								unreadChat={unread?.chat}
								unreadFiles={unread?.files}
							/>
							{sideChatSheet ? (
								<Suspense fallback={null}>
									<ChatSideChat
										key={sideChatSheet.session.id}
										{...sideChatSheet}
									/>
								</Suspense>
							) : null}
							{selectedWorkspace ? (
								<WorkspaceShareDialog
									workspaceId={selectedWorkspace.id}
									workspaceName={selectedWorkspace.name}
									visibility={selectedWorkspace.visibility}
									item={selectedShareItem}
									initialScope="item"
									open={focusShareOpen}
									onOpenChange={setFocusShareOpen}
								/>
							) : null}
						</Page>
					</UnreadFilesContext.Provider>
				</ChatOutputLinkContext.Provider>
			</WorkspaceChatFocusProvider>
			{palette ? (
				<Suspense fallback={null}>
					<OsCommandPalette {...palette} />
				</Suspense>
			) : null}
		</AppRuntimeDraftProvider>
	);
}
