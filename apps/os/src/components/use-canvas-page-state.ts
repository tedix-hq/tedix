import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type ComponentProps,
} from "react";
import type { WorkspaceMenuItem } from "@/components/workspace-item-menu";
import type { OsCommandPalette } from "@/components/os-command-palette";
import {
	persistWorkspaceOutputsPanelExpanded,
	restoreWorkspaceOutputsPanelExpanded,
	workspaceOutputsPanelItems,
} from "@/components/workspace-outputs-model";
import type { WorkspaceOutputsPanel } from "@/components/workspace-outputs-panel";
import {
	canvasDocFromSearch,
	canvasDocsFromSearch,
	canvasDocKey,
	type CanvasDocSelection,
	type CanvasWorkpieceSelection,
	type CanvasMobilePane,
	type CanvasSearch,
	type CanvasWorkpieceMode,
} from "@/lib/canvas-search";
import { useWorkspacePresence } from "@/lib/workspace-presence";
import { hostWorkspaceChatDrafts } from "@/lib/workspace-chat-draft-handoff";
import { usePushConversation } from "@/lib/use-push-conversation";
import { OS_COPY } from "@/shared/os-copy";
import {
	isCanvasSimpleMode,
	restoreCanvasChatCollapsed,
	persistCanvasChatCollapsed,
	CANVAS_PHONE_QUERY,
	useCanvasMediaQuery,
	useCanvasNarrow,
	useCanvasPanelLayout,
	canvasColumnView,
} from "./canvas-layout-state";
import { useCanvasWorkspaceMenu } from "./canvas-workspace-header";
import { useCanvasChatState, useCanvasUnread } from "./canvas-chat-column";
import { useCanvasShortcuts } from "./use-canvas-shortcuts";
import { useCanvasStageState } from "./use-canvas-stage-state";
import { useCanvasWorkspaceData } from "./use-canvas-workspace-data";
import { useCanvasDocReconciliation } from "./use-canvas-doc-reconciliation";
import { createCanvasDocActions } from "./canvas-doc-actions";
import { useCanvasTabActions } from "./use-canvas-tab-actions";
import { useCanvasWorkpieceEditor } from "./use-canvas-workpiece-editor";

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
	const [resourceRailOpen, setResourceRailOpen] = useState(
		(requestedPane ?? (requestedDoc ? "workpiece" : "chat")) === "resources",
	);
	const [chatCollapsed, setChatCollapsed] = useState(() =>
		restoreCanvasChatCollapsed(window.localStorage),
	);
	// A link that asks for a conversation (an unread row, a notification)
	// shows the chat on a wide screen too, without changing the saved choice.
	useEffect(() => {
		if (requestedPane === "chat" && requestedConversation)
			setChatCollapsed(false);
	}, [requestedPane, requestedConversation]);
	const toggleChatCollapsed = () => {
		setChatCollapsed((value) => {
			persistCanvasChatCollapsed(window.localStorage, !value);
			return !value;
		});
	};
	const [outputsPanelExpanded, setOutputsPanelExpanded] = useState(() =>
		restoreWorkspaceOutputsPanelExpanded(
			window.localStorage,
			window.innerWidth,
		),
	);
	const [focusMode, setFocusMode] = useState(requestedFocus === true);
	const [mobilePane, setMobilePane] = useState<CanvasMobilePane>(
		requestedPane ?? (requestedDoc ? "workpiece" : "chat"),
	);
	const narrow = useCanvasNarrow();
	const phone = useCanvasMediaQuery(CANVAS_PHONE_QUERY);
	const {
		selectedDoc,
		setSelectedDoc,
		newEditorId,
		setNewEditorId,
		missingWorkpiece,
		setMissingWorkpiece,
		addSourceOpen,
		setAddSourceOpen,
		workpieceActionsSlot,
		setWorkpieceActionsSlot,
		focusShareOpen,
		setFocusShareOpen,
		openedDocs,
		setOpenedDocs,
		closedTabs,
		setClosedTabs,
		stagePaneOpen,
		setStagePaneOpen,
		paneRequestKeyRef,
		pendingCloseRef,
		cancelPendingClose,
		openStagePane,
		noteUnaskedSelection,
		enteringKey,
		setEnteringKey,
		workpieceMode,
		setWorkpieceMode,
		stagedPreviewTarget,
		setStagedPreviewTarget,
		closeStagedPreview,
		onStagedPreviewChange,
		selectionRequestRef,
		mountedRef,
		primaryWorkpieceWorkspaceRef,
		openedDocsRef,
		updateOpenedDocs,
		stageContentRef,
	} = useCanvasStageState(requestedWorkspaceId, requestedDoc, requestedView);
	const {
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
	} = useCanvasChatState(requestedConversation);
	// Width/opacity motion is for the later reveal of the stage, never for the
	// first paint: it starts off on mount and arms once the document lists have
	// painted or on the first manual pane change, and pointer resizing switches
	// it off so the drag tracks the cursor.
	const [transitionEnabled, setTransitionEnabled] = useState(false);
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
	const { paletteOpen, setPaletteOpen, leaveFocusMode } = useCanvasShortcuts({
		canvasSearch,
		writeCanvasSearch,
		focusMode,
		setFocusMode,
		stageContentRef,
	});

	const {
		workspaces,
		selectedWorkspace,
		workspaceId,
		operationalContext,
		repositoryTitles,
		canAttachEditor,
		chatViewOnly,
		canAuthorWorkspace,
		selectWorkspace,
		preferredAppId,
		appNavigationPending,
		outputLibrary,
		resources,
		gadgets,
		outputs,
		tabDetailsPending,
		documentsLoaded,
		uploadedFiles,
		mediaFiles,
		linkedOutputEditors,
		outputEditors,
		outputEditorsReady,
		namedApps,
		selectedApp,
		openingOutputId,
		documentCount,
		selectedGadgetDetail,
		selectedIsRuntimeApp,
		selectedDraftCount,
		selectedSavesAppState,
		selectedAppDataVisible,
		selectedMediaKind,
		selectedOutputKind,
		selectedOutput,
	} = useCanvasWorkspaceData({
		requestedWorkspaceId,
		queryClient,
		navigate,
		requestedPane,
		requestedDoc,
		requestedDocs,
		selectedDoc,
		setSelectedDoc,
		setMissingWorkpiece,
		setResourceRailOpen,
		setFocusMode,
		setMobilePane,
		openedDocs,
		cancelPendingClose,
		setWorkpieceMode,
		activeConversationId,
		setTransitionEnabled,
		selectionRequestRef,
		visitedWorkspaceRef,
		updateOpenedDocs,
	});
	// While this workspace is on screen, chat notifications for it are not sent.
	const pushVisibilityRef = usePushConversation(
		workspaceId ? `workspace:${workspaceId}` : null,
	);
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
				mobilePane === "workpiece" || mobilePane === "files"
					? "Files"
					: mobilePane === "resources"
						? OS_COPY.workspace.overview
						: mobilePane === "work"
							? "Work"
							: mobilePane === "agents"
								? "Agents"
								: "Chat",
			...(chatAt ? { chatAt } : {}),
		},
	});

	const { removeUnavailableDocs } = useCanvasDocReconciliation({
		queryClient,
		canvasSearch,
		requestedView,
		requestedPane,
		requestedFocus,
		requestedDoc,
		requestedDocs,
		selectedDoc,
		setSelectedDoc,
		setMissingWorkpiece,
		setResourceRailOpen,
		setFocusMode,
		setMobilePane,
		setOpenedDocs,
		closedTabs,
		setClosedTabs,
		narrow,
		paneRequestKeyRef,
		cancelPendingClose,
		openStagePane,
		noteUnaskedSelection,
		setWorkpieceMode,
		selectionRequestRef,
		mountedRef,
		primaryWorkpieceWorkspaceRef,
		openedDocsRef,
		writeCanvasSearch,
		updateOpenedDocs,
		workspaceId,
		canAuthorWorkspace,
		preferredAppId,
		appNavigationPending,
		gadgets,
		outputs,
		tabDetailsPending,
		linkedOutputEditors,
		outputEditors,
		outputEditorsReady,
	});

	const {
		openedDocsSearch,
		openCanvasDoc,
		selectGadget,
		selectOutput,
		openChatOutput,
	} = createCanvasDocActions({
		queryClient,
		navigate,
		setSelectedDoc,
		setNewEditorId,
		setMissingWorkpiece,
		setResourceRailOpen,
		setFocusMode,
		setMobilePane,
		paneRequestKeyRef,
		pendingCloseRef,
		cancelPendingClose,
		openStagePane,
		setEnteringKey,
		setWorkpieceMode,
		closeStagedPreview,
		selectionRequestRef,
		mountedRef,
		openedDocsRef,
		writeCanvasSearch,
		updateOpenedDocs,
		workspaceId,
		outputs,
		outputEditors,
	});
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
		openEditor: (gadgetId: string) => void selectGadget(gadgetId),
	};
	const stageOutputLinks = chatOutputLinks;

	const showCanvasResources = () => {
		setTransitionEnabled(true);
		openStagePane();
		setFocusMode(false);
		setResourceRailOpen(true);
		setMobilePane("resources");
		writeCanvasSearch({ ...canvasSearch, pane: "resources", focus: undefined });
	};

	const outputsPanelItems = useMemo(
		() =>
			workspaceOutputsPanelItems(
				outputs.data?.items ?? [],
				gadgets.data?.items ?? [],
				linkedOutputEditors,
				uploadedFiles,
			),
		[
			gadgets.data?.items,
			linkedOutputEditors,
			uploadedFiles,
			outputs.data?.items,
		],
	);
	const outputsPanelList = {
		items: outputsPanelItems,
		participants: workspaceParticipants,
		loading:
			workspaceId !== null &&
			(outputs.isPending ||
				gadgets.isPending ||
				resources.isPending ||
				outputLibrary.isPending),
		error: outputs.isError,
		onRetry: () => void outputs.refetch(),
		retrying: outputs.isFetching,
		selectedDoc: selectedDoc?.type === "repository" ? null : selectedDoc,
	};
	const openOutputsPanelItem = (doc: CanvasDocSelection) => {
		setTransitionEnabled(true);
		if (doc.type === "gadget") void selectGadget(doc.id);
		else selectOutput(doc.id);
	};
	const openNewOfficeEditor = (gadgetId: string) => {
		setTransitionEnabled(true);
		selectionRequestRef.current += 1;
		openCanvasDoc({ type: "gadget", id: gadgetId });
		setNewEditorId(gadgetId);
	};
	const openOutputsPanelItemInBackground = (item: CanvasDocSelection) => {
		const editorId =
			item.type === "output" ? outputEditors.get(item.id) : undefined;
		const doc = editorId ? { type: "gadget" as const, id: editorId } : item;
		const current = openedDocsRef.current;
		if (current.some((open) => canvasDocKey(open) === canvasDocKey(doc)))
			return;
		const next = [...current, doc];
		openedDocsRef.current = next;
		setOpenedDocs(next);
		if (requestedDoc)
			writeCanvasSearch(
				{ ...canvasSearch, workpieces: openedDocsSearch(next) },
				true,
			);
	};
	const changeOutputsPanelExpanded = (expanded: boolean) => {
		setOutputsPanelExpanded(expanded);
		persistWorkspaceOutputsPanelExpanded(window.localStorage, expanded);
	};
	/** A pane choice from the phone switcher or the Files rail. */
	const showPane = (pane: CanvasMobilePane) => {
		closeStagedPreview?.();
		setTransitionEnabled(true);
		if (pane !== "chat" && pane !== "files") openStagePane();
		// A wide screen always shows the Files rail; asking for it unfolds it.
		if (pane === "files" && !narrow) setOutputsPanelExpanded(true);
		setMobilePane(pane);
		setResourceRailOpen(pane === "resources");
		if (pane !== "workpiece") setFocusMode(false);
		writeCanvasSearch({
			...canvasSearch,
			pane,
			focus: pane === "workpiece" ? canvasSearch.focus : undefined,
		});
	};
	const togglePalettePane = (pane: "chat" | "files") => {
		if (narrow) {
			const otherPane = pane === "chat" ? "files" : "chat";
			showPane(
				mobilePane !== pane ? pane : selectedDoc ? "workpiece" : otherPane,
			);
			return;
		}
		if (focusMode) leaveFocusMode();
		if (pane === "files")
			changeOutputsPanelExpanded(focusMode || !outputsPanelExpanded);
		else if (!focusMode || chatCollapsed) toggleChatCollapsed();
	};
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
	const selectWorkpieceMode = (mode: CanvasWorkpieceMode) => {
		setTransitionEnabled(true);
		openStagePane();
		setWorkpieceMode(mode);
		setResourceRailOpen(false);
		setMobilePane("workpiece");
		writeCanvasSearch({
			...canvasSearch,
			view: mode === "workpiece" ? undefined : mode,
			pane: "workpiece",
		});
	};
	const enterFocusMode = () => {
		setFocusMode(true);
		setResourceRailOpen(false);
		setMobilePane("workpiece");
		writeCanvasSearch({ ...canvasSearch, pane: "workpiece", focus: true });
	};

	const unresolvedWorkpiece =
		missingWorkpiece && missingWorkpiece.workspaceId === workspaceId
			? missingWorkpiece.doc
			: null;
	const simpleMode = isCanvasSimpleMode({
		documentsLoaded,
		documentCount,
		requestedDoc,
		requestedPane,
		unresolvedWorkpiece,
	});
	/**
	 * `pane` is a mobile/override param. A conversation change writes it only
	 * when a workpiece is open — there the URL reconciliation would otherwise
	 * flip the phone back to the workpiece — and never on a document-less
	 * workspace, where an explicit pane would end the chat-first layout.
	 */
	const conversationPane = selectedDoc ? "chat" : canvasSearch.pane;

	const workspaceMissing =
		workspaces.data !== undefined && workspaceId === null;
	const canvasView = canvasColumnView({
		pane: mobilePane,
		libraryOpen: resourceRailOpen,
		hasSelection: selectedDoc !== null,
		unresolvedWorkpiece: unresolvedWorkpiece !== null,
		workspaceMissing,
	});
	/*
	 * One closed state for the side panel: nothing to show in it, or a panel
	 * the person closed. A phone shows one pane at a time instead, and a notice
	 * the panel has to deliver keeps it open.
	 */
	const stageOpen =
		closeStagedPreview !== null ||
		(!simpleMode &&
			canvasView !== null &&
			(narrow ||
				stagePaneOpen ||
				focusMode ||
				workspaceMissing ||
				unresolvedWorkpiece !== null));
	const {
		chatCollapsedActive,
		visibleMobilePane,
		chatHidden,
		filesVisible,
		filesPanel,
		sidePanel,
		resizingPanel,
	} = useCanvasPanelLayout({
		narrow,
		focusMode,
		stageOpen,
		stagePreviewOpen: closeStagedPreview !== null,
		chatCollapsed,
		mobilePane,
		workspaceId,
		outputsPanelExpanded,
	});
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

	const {
		closeStage,
		closeCanvasDoc,
		closeOtherCanvasDocs,
		closeCanvasDocsToRight,
		closeAllCanvasDocs,
		selectCanvasTab,
		selectAdjacentCanvasTab,
		selectCanvasTabAt,
		reopenCandidate,
		reopenCanvasTab,
		moveCanvasDoc,
	} = useCanvasTabActions({
		requestedWorkspaceId,
		canvasSearch,
		selectedDoc,
		setSelectedDoc,
		setResourceRailOpen,
		focusMode,
		setFocusMode,
		setMobilePane,
		openedDocs,
		setOpenedDocs,
		closedTabs,
		setClosedTabs,
		narrow,
		setStagePaneOpen,
		pendingCloseRef,
		cancelPendingClose,
		setChatFocusRequest,
		setWorkpieceMode,
		closeStagedPreview,
		transitionEnabled,
		setTransitionEnabled,
		selectionRequestRef,
		primaryWorkpieceWorkspaceRef,
		openedDocsRef,
		writeCanvasSearch,
		updateOpenedDocs,
		paletteOpen,
		workspaceId,
		openedDocsSearch,
		openCanvasDoc,
		showPane,
		togglePalettePane,
		canvasView,
		stageOpen,
	});

	const renameItemFor = (
		doc: CanvasWorkpieceSelection,
	): WorkspaceMenuItem | undefined => {
		if (doc.type === "repository" || outputsPanelList.loading) return;
		const gadgetId = doc.type === "gadget" ? doc.id : doc.linkedGadgetId;
		// If editor bindings could not load, a gadget might still belong to a file.
		if (gadgetId && resources.isError) return;
		const item = outputsPanelItems.find((item) =>
			gadgetId
				? (item.doc.type === "gadget" && item.doc.id === gadgetId) ||
					item.mediaEditorId === gadgetId
				: item.outputId === doc.id,
		);
		if (!item) return;
		return { ...item, gadgetId: item.outputId ? undefined : gadgetId };
	};
	const breadcrumbTitle = selectedApp?.name ?? selectedOutput?.title;
	const breadcrumbItem =
		canAuthorWorkspace && selectedDoc ? renameItemFor(selectedDoc) : undefined;
	const breadcrumbItemKey =
		breadcrumbItem?.outputId ?? breadcrumbItem?.gadgetId;
	const {
		opensInEditor,
		selectedEditedOutputId,
		selectedShareItem,
		selectedFileEditorKind,
		shownWorkpieceMode,
		fileEditorIds,
		gadgetTabs,
		workpieceViewControls,
	} = useCanvasWorkpieceEditor({
		queryClient,
		canvasSearch,
		selectedDoc,
		setSelectedDoc,
		openedDocs,
		phone,
		workpieceMode,
		mountedRef,
		openedDocsRef,
		writeCanvasSearch,
		updateOpenedDocs,
		workspaceId,
		operationalContext,
		canAttachEditor,
		outputs,
		mediaFiles,
		outputEditors,
		outputEditorsReady,
		selectedIsRuntimeApp,
		selectedDraftCount,
		selectedAppDataVisible,
		selectedMediaKind,
		selectedOutputKind,
		selectWorkpieceMode,
	});
	const showSelectedGadget =
		selectedDoc?.type === "gadget" &&
		workpieceMode !== "connections" &&
		workpieceMode !== "activity" &&
		workpieceMode !== "change-records" &&
		shownWorkpieceMode !== "data" &&
		shownWorkpieceMode !== "operations" &&
		(!narrow || mobilePane === "workpiece");

	const workspaceMenuItems = useCanvasWorkspaceMenu({
		selectedOutput,
		outputs,
		selectedEditedOutputId,
		canAuthorWorkspace,
		workspaceId,
		selectedDoc,
		selectWorkpieceMode,
	});

	return {
		workspaceId,
		selectedWorkspace,
		selectedDoc,
		activeAppId: showSelectedGadget && stageOpen ? selectedDoc.id : undefined,
		unread,
		unreadFiles,
		pushVisibilityRef,
		agentWorking,
		filesVisible,
		filesPanel,
		sidePanel,
		visibleMobilePane,
		showPane,
		surface: {
			"data-canvas-focus": focusMode || undefined,
			"data-chat-collapsed": chatCollapsedActive || undefined,
			"data-mobile-pane": visibleMobilePane,
			"data-resource-rail-open": resourceRailOpen,
			"data-resizing-panel": resizingPanel || undefined,
			"data-simple-mode": simpleMode && !closeStagedPreview,
			"data-file-editor": opensInEditor || openingOutputId ? "" : undefined,
			"data-stage-open": stageOpen,
			"data-canvas-transition": transitionEnabled && !resizingPanel,
		},
		header: {
			chatCollapsed,
			toggleChatCollapsed,
			outputsPanelExpanded,
			activeConversationId,
			renamingItemKey,
			setRenamingItemKey,
			selectedWorkspace,
			workspaceId,
			selectWorkspace,
			selectedApp,
			selectedOutput,
			workspaceParticipants,
			openOutputsPanelItem,
			changeOutputsPanelExpanded,
			enterFocusMode,
			canvasView,
			stageOpen,
			unread,
			breadcrumbTitle,
			breadcrumbItem,
			breadcrumbItemKey,
			selectedShareItem,
			workspaceMenuItems,
		},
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
		stage: {
			queryClient,
			navigate,
			canvasSearch,
			selectedDoc,
			newEditorId,
			setNewEditorId,
			setAddSourceOpen,
			setResourceRailOpen,
			workpieceActionsSlot,
			setWorkpieceActionsSlot,
			focusMode,
			setFocusMode,
			setFocusShareOpen,
			mobilePane,
			setMobilePane,
			openedDocs,
			narrow,
			enteringKey,
			setEnteringKey,
			workpieceMode,
			setStagedPreviewTarget,
			closeStagedPreview,
			sendWidgetFollowUp,
			chatConversations,
			writeCanvasSearch,
			stageContentRef,
			workspaces,
			selectedWorkspace,
			workspaceId,
			repositoryTitles,
			canAuthorWorkspace,
			outputLibrary,
			resources,
			gadgets,
			outputs,
			mediaFiles,
			namedApps,
			openingOutputId,
			selectedGadgetDetail,
			selectedIsRuntimeApp,
			selectedSavesAppState,
			selectedMediaKind,
			workspaceParticipants,
			removeUnavailableDocs,
			selectGadget,
			selectOutput,
			stageOutputLinks,
			showCanvasResources,
			openNewOfficeEditor,
			openAgentRun,
			selectWorkpieceMode,
			unresolvedWorkpiece,
			simpleMode,
			canvasView,
			stageOpen,
			sidePanel,
			closeStage,
			closeCanvasDoc,
			closeOtherCanvasDocs,
			closeCanvasDocsToRight,
			closeAllCanvasDocs,
			selectCanvasTab,
			moveCanvasDoc,
			renameItemFor,
			opensInEditor,
			selectedFileEditorKind,
			shownWorkpieceMode,
			fileEditorIds,
			gadgetTabs,
			showSelectedGadget,
			workpieceViewControls,
		},
		files:
			workspaceId !== null
				? ({
						...outputsPanelList,
						canRename: canAuthorWorkspace,
						workspaceId,
						expanded: narrow || outputsPanelExpanded,
						canvasView:
							canvasView === "library" ||
							canvasView === "work" ||
							canvasView === "agents"
								? canvasView
								: null,
						onBrowseLibrary: showCanvasResources,
						onOpenWork: () => showPane("work"),
						onOpenAgents: () => showPane("agents"),
						onSelect: openOutputsPanelItem,
						onOfficeEditorCreated: openNewOfficeEditor,
						onOpenInBackground: openOutputsPanelItemInBackground,
						onOpenAppDraft: (gadgetId) =>
							openCanvasDoc({ type: "gadget", id: gadgetId }, "edit"),
						onMoved: (items) =>
							removeUnavailableDocs((doc) =>
								items.some((item) =>
									doc.type === "output"
										? doc.id === item.outputId
										: doc.type === "gadget" &&
											(doc.id === item.doc.id || doc.id === item.mediaEditorId),
								),
							),
					} satisfies ComponentProps<typeof WorkspaceOutputsPanel>)
				: null,
		addSource: { workspaceId, addSourceOpen, setAddSourceOpen },
		focusShareOpen,
		setFocusShareOpen,
		selectedShareItem,
		palette: paletteOpen
			? ({
					open: paletteOpen,
					onOpenChange: setPaletteOpen,
					workspaceName: selectedWorkspace?.name,
					workspaceActions: {
						closeTab: selectedDoc
							? () => closeCanvasDoc(canvasDocKey(selectedDoc))
							: undefined,
						reopenTab:
							reopenCandidate || pendingCloseRef.current
								? reopenCanvasTab
								: undefined,
						previousTab:
							openedDocs.length > 1
								? () => selectAdjacentCanvasTab(-1)
								: undefined,
						nextTab:
							openedDocs.length > 1
								? () => selectAdjacentCanvasTab(1)
								: undefined,
						selectTabAt: selectCanvasTabAt,
						tabCount: openedDocs.length,
						rename: breadcrumbItemKey
							? () => {
									if (focusMode) leaveFocusMode();
									setRenamingItemKey(breadcrumbItemKey);
								}
							: undefined,
						toggleChat:
							narrow || stageOpen ? () => togglePalettePane("chat") : undefined,
						toggleFiles: () => togglePalettePane("files"),
						toggleFocus:
							canvasView === "doc" && stageOpen
								? focusMode
									? leaveFocusMode
									: enterFocusMode
								: undefined,
						focused: focusMode,
					},
				} satisfies ComponentProps<typeof OsCommandPalette>)
			: null,
	};
}
