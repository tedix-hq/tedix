import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
	useCallback,
	useEffect,
	useEffectEvent,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	canvasDocFromSearch,
	canvasDocsFromSearch,
	type CanvasSearch,
} from "@/lib/canvas-search";
import { useWorkspacePresence } from "@/lib/workspace-presence";
import { OS_COPY } from "@/shared/os-copy";
import { useCanvasChatState } from "./canvas-chat-column";
import { useCanvasPageChat } from "./use-canvas-chat-state";
import { useCanvasDocuments } from "./use-canvas-documents";
import {
	useCanvasLayoutState,
	useCanvasStageLayout,
} from "./use-canvas-layout";
import {
	useCanvasPanelTabs,
	useCanvasPanelViews,
} from "./use-canvas-panel-views";
import { useCanvasShortcuts } from "./use-canvas-shortcuts";
import { useCanvasStageState } from "./use-canvas-stage-state";
import { useCanvasWorkspaceData } from "./use-canvas-workspace-data";

export function useCanvasPageState(requestedWorkspaceId: string) {
	const queryClient = useQueryClient();
	const navigate = useNavigate({ from: "/workspace/$workspaceId" });
	const canvasSearch: CanvasSearch = useSearch({
		from: "/_session/_chrome-free/workspace_/$workspaceId",
	});
	const {
		conversation: requestedConversation,
		workpiece: requestedWorkpiece,
		view: requestedView,
		pane: requestedPane,
		focus: requestedFocus,
	} = canvasSearch;
	const requestedDoc = useMemo(
		() => canvasDocFromSearch(requestedWorkpiece),
		[requestedWorkpiece],
	);
	const requestedDocs = useMemo(
		() => canvasDocsFromSearch(canvasSearch.workpieces),
		[canvasSearch.workpieces],
	);
	const layout = useCanvasLayoutState({
		requestedPane,
		requestedDoc,
		requestedFocus,
		requestedConversation,
	});
	const { setOutputsPanelExpanded } = layout;
	const stage = useCanvasStageState(
		requestedWorkspaceId,
		requestedDoc,
		requestedView,
		requestedPane,
	);
	const closePreviewForFolder = useEffectEvent(() =>
		stage.closeStagedPreview?.(),
	);
	useEffect(() => {
		if (!canvasSearch.folder) return;
		closePreviewForFolder();
		setOutputsPanelExpanded(true);
	}, [requestedWorkspaceId, canvasSearch.folder, setOutputsPanelExpanded]);
	const chatState = useCanvasChatState(requestedConversation);
	const visitedWorkspaceRef = useRef<string | null>(null);

	const writeCanvasSearch = useCallback(
		(next: CanvasSearch, replace = false) => {
			void navigate({
				search: Object.hasOwn(next, "conversation")
					? next
					: { ...next, conversation: canvasSearch.conversation },
				replace,
			});
		},
		[canvasSearch.conversation, navigate],
	);

	const [renamingItemKey, setRenamingItemKey] = useState<string | null>(null);
	const shortcuts = useCanvasShortcuts({
		canvasSearch,
		writeCanvasSearch,
		focusMode: layout.focusMode,
		setFocusMode: layout.setFocusMode,
		stageContentRef: stage.stageContentRef,
	});

	const data = useCanvasWorkspaceData({
		requestedWorkspaceId,
		queryClient,
		navigate,
		requestedPane,
		requestedDoc,
		requestedDocs,
		selectedDoc: stage.selectedDoc,
		setSelectedDoc: stage.setSelectedDoc,
		setMissingWorkpiece: stage.setMissingWorkpiece,
		setResourceRailOpen: layout.setResourceRailOpen,
		setFocusMode: layout.setFocusMode,
		setMobilePane: layout.setMobilePane,
		openedDocs: stage.openedDocs,
		cancelPendingClose: stage.cancelPendingClose,
		setWorkpieceMode: stage.setWorkpieceMode,
		activeConversationId: chatState.activeConversationId,
		setTransitionEnabled: layout.setTransitionEnabled,
		selectionRequestRef: stage.selectionRequestRef,
		visitedWorkspaceRef,
		updateOpenedDocs: stage.updateOpenedDocs,
	});
	const { workspaceId, selectedApp, selectedOutput } = data;
	const workspaceParticipants = useWorkspacePresence({
		workspaceId,
		location: {
			surface: "canvas",
			...(selectedApp
				? {
						artifactKind: "gadget" as const,
						artifactId: selectedApp.id,
						artifactLabel: selectedApp.name,
					}
				: selectedOutput
					? {
							artifactKind: "output" as const,
							artifactId: selectedOutput.id,
							artifactLabel: selectedOutput.title,
						}
					: {}),
			selectionLabel:
				layout.mobilePane === "workpiece" || layout.mobilePane === "files"
					? "Files"
					: layout.mobilePane === "resources"
						? OS_COPY.workspace.overview
						: layout.mobilePane === "work"
							? "Work"
							: layout.mobilePane === "agents"
								? "Agents"
								: "Chat",
			...(chatState.chatAt ? { chatAt: chatState.chatAt } : {}),
		},
	});
	const panelTabs = useCanvasPanelTabs({
		workspaceId,
		activeConversationId: chatState.activeConversationId,
		conversations: chatState.chatConversations,
	});
	const stageLayout = useCanvasStageLayout({
		canvasSearch,
		writeCanvasSearch,
		requestedDoc,
		requestedPane,
		leaveFocusMode: shortcuts.leaveFocusMode,
		layout,
		stage,
		data,
		panelTabs: panelTabs.panelTabs,
	});
	const panelViews = useCanvasPanelViews({
		workspaceId,
		cloudBrowser:
			!layout.narrow &&
			!data.chatViewOnly &&
			workspaceId &&
			!chatState.conversationListOpen &&
			chatState.activeConversationId &&
			chatState.chatConversations.some(
				(row) => row.id === chatState.activeConversationId && row.tediId,
			)
				? { workspaceId, conversationId: chatState.activeConversationId }
				: null,
		narrow: layout.narrow,
		canvasSearch,
		writeCanvasSearch,
		setMobilePane: layout.setMobilePane,
		selectedDoc: stage.selectedDoc,
		canvasView: stageLayout.canvasView,
		stageOpen: stageLayout.stageOpen,
		itemOpening:
			requestedDoc !== null &&
			stage.selectedDoc === null &&
			stage.stagePaneOpen,
		showPane: stageLayout.showPane,
		tabs: panelTabs,
	});
	const docs = useCanvasDocuments({
		queryClient,
		navigate,
		canvasSearch,
		writeCanvasSearch,
		requestedWorkspaceId,
		requestedView,
		requestedPane,
		requestedFocus,
		requestedDoc,
		requestedDocs,
		workspaceParticipants,
		setRenamingItemKey,
		chatState,
		layout,
		stage,
		data,
		stageLayout,
		shortcuts,
		closePanelView: panelViews.closePanelView,
	});
	const chatPanel = useCanvasPageChat({
		queryClient,
		canvasSearch,
		writeCanvasSearch,
		workspaceParticipants,
		chatState,
		layout,
		stage,
		data,
		stageLayout,
		documents: docs,
		panelViews,
	});

	return {
		workspaceId,
		selectedWorkspace: data.selectedWorkspace,
		activeAppId: docs.activeAppId,
		unread: chatPanel.unread,
		unreadFiles: chatPanel.unreadFiles,
		pushVisibilityRef: chatPanel.pushVisibilityRef,
		agentWorking: chatState.agentWorking,
		filesVisible: stageLayout.filesVisible,
		filesCover: stageLayout.filesCover,
		filesPanel: stageLayout.filesPanel,
		sidePanel: stageLayout.sidePanel,
		visibleMobilePane: stageLayout.visibleMobilePane,
		showPane: stageLayout.showPane,
		surface: {
			"data-canvas-focus": layout.focusMode || undefined,
			"data-chat-collapsed": stageLayout.chatCollapsedActive || undefined,
			"data-mobile-pane": stageLayout.visibleMobilePane,
			"data-resource-rail-open": layout.resourceRailOpen,
			"data-resizing-panel": stageLayout.resizingPanel || undefined,
			"data-simple-mode": stageLayout.simpleMode && !stage.closeStagedPreview,
			"data-file-editor":
				docs.opensInEditor || data.openingOutputId ? "" : undefined,
			"data-stage-open": stageLayout.stageOpen,
			"data-canvas-transition":
				layout.transitionEnabled && !stageLayout.resizingPanel,
		},
		header: {
			phone: layout.phone,
			chatCollapsed: layout.chatCollapsed,
			toggleChatCollapsed: layout.toggleChatCollapsed,
			outputsPanelExpanded: layout.outputsPanelExpanded,
			activeConversationId: chatState.activeConversationId,
			renamingItemKey,
			setRenamingItemKey,
			selectedWorkspace: data.selectedWorkspace,
			workspaceId,
			selectWorkspace: data.selectWorkspace,
			selectedApp,
			selectedOutput,
			workspaceParticipants,
			openOutputsPanelItem: docs.openOutputsPanelItem,
			changeOutputsPanelExpanded: layout.changeOutputsPanelExpanded,
			enterFocusMode: stageLayout.enterFocusMode,
			canvasView: stageLayout.canvasView,
			stageOpen: stageLayout.stageOpen,
			unread: chatPanel.unread,
			breadcrumbTitle: docs.breadcrumbTitle,
			breadcrumbItem: docs.breadcrumbItem,
			breadcrumbItemKey: docs.breadcrumbItemKey,
			selectedShareItem: docs.selectedShareItem,
			workspaceMenuItems: docs.workspaceMenuItems,
		},
		chat: chatPanel.chat,
		stage: {
			phone: layout.phone,
			queryClient,
			navigate,
			canvasSearch,
			selectedDoc: stage.selectedDoc,
			newEditorId: stage.newEditorId,
			setNewEditorId: stage.setNewEditorId,
			setAddSourceOpen: stage.setAddSourceOpen,
			setResourceRailOpen: layout.setResourceRailOpen,
			workpieceActionsSlot: stage.workpieceActionsSlot,
			setWorkpieceActionsSlot: stage.setWorkpieceActionsSlot,
			focusMode: layout.focusMode,
			setFocusMode: layout.setFocusMode,
			setFocusShareOpen: stage.setFocusShareOpen,
			mobilePane: layout.mobilePane,
			setMobilePane: layout.setMobilePane,
			openedDocs: stage.openedDocs,
			narrow: layout.narrow,
			enteringKey: stage.enteringKey,
			setEnteringKey: stage.setEnteringKey,
			workpieceMode: stage.workpieceMode,
			setStagedPreviewTarget: stage.setStagedPreviewTarget,
			closeStagedPreview: stage.closeStagedPreview,
			sendWidgetFollowUp: chatState.sendWidgetFollowUp,
			chatConversations: chatState.chatConversations,
			writeCanvasSearch,
			stageContentRef: stage.stageContentRef,
			workspaceDetail: data.workspaceDetail,
			selectedWorkspace: data.selectedWorkspace,
			workspaceId,
			repositoryTitles: data.repositoryTitles,
			canAuthorWorkspace: data.canAuthorWorkspace,
			outputLibrary: data.outputLibrary,
			resources: data.resources,
			gadgets: data.gadgets,
			outputs: data.outputs,
			mediaFiles: data.mediaFiles,
			namedApps: data.namedApps,
			outputEditors: data.outputEditors,
			openingOutputId: data.openingOutputId,
			selectedGadgetDetail: data.selectedGadgetDetail,
			selectedIsRuntimeApp: data.selectedIsRuntimeApp,
			selectedSavesAppState: data.selectedSavesAppState,
			selectedMediaKind: data.selectedMediaKind,
			workspaceParticipants,
			removeUnavailableDocs: docs.removeUnavailableDocs,
			selectGadget: docs.selectGadget,
			selectOutput: docs.selectOutput,
			showCanvasResources: stageLayout.showCanvasResources,
			openNewOfficeEditor: docs.openNewOfficeEditor,
			openAgentRun: chatPanel.openAgentRun,
			selectWorkpieceMode: docs.selectWorkpieceMode,
			unresolvedWorkpiece: stageLayout.unresolvedWorkpiece,
			itemLoadError: data.itemLoadError,
			simpleMode: stageLayout.simpleMode,
			canvasView: stageLayout.canvasView,
			stageOpen: stageLayout.stageOpen,
			sidePanel: stageLayout.sidePanel,
			closeStage: docs.closeStage,
			closeCanvasDoc: docs.closeCanvasDoc,
			closeOtherCanvasDocs: docs.closeOtherCanvasDocs,
			closeCanvasDocsToRight: docs.closeCanvasDocsToRight,
			closeAllCanvasDocs: docs.closeAllCanvasDocs,
			selectCanvasTab: docs.selectCanvasTab,
			moveCanvasDoc: docs.moveCanvasDoc,
			renameItemFor: docs.renameItemFor,
			opensInEditor: docs.opensInEditor,
			selectedFileEditorKind: docs.selectedFileEditorKind,
			shownWorkpieceMode: docs.shownWorkpieceMode,
			editedOutputIds: docs.editedOutputIds,
			gadgetTabs: docs.gadgetTabs,
			showSelectedGadget: docs.showSelectedGadget,
			workpieceViewControls: docs.workpieceViewControls,
			panel: {
				...panelViews,
				tabs: panelTabs.panelTabs,
				onSelect: stageLayout.showPane,
			},
		},
		rail: panelViews.rail,
		// Beside the chat a side chat is a tab of the panel; here it is a sheet.
		sideChatSheet:
			layout.narrow && panelTabs.side.session && panelTabs.side.request > 0
				? {
						...panelTabs.side.body,
						session: panelTabs.side.session,
						open: panelTabs.side.open,
					}
				: null,
		files: docs.files,
		addSource: {
			workspaceId,
			addSourceOpen: stage.addSourceOpen,
			setAddSourceOpen: stage.setAddSourceOpen,
		},
		focusShareOpen: stage.focusShareOpen,
		setFocusShareOpen: stage.setFocusShareOpen,
		selectedShareItem: docs.selectedShareItem,
		openPalette: shortcuts.openPalette,
		palette: docs.palette,
	};
}
