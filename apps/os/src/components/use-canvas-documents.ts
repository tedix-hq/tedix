import type { QueryClient } from "@tanstack/react-query";
import type { UseNavigateResult } from "@tanstack/react-router";
import { useMemo, type ComponentProps } from "react";
import type { WorkspaceMenuItem } from "@/components/workspace-item-menu";
import type { OsCommandPalette } from "@/components/os-command-palette";
import { workspaceOutputsPanelItems } from "@/components/workspace-outputs-model";
import type { WorkspaceOutputsPanel } from "@/components/workspace-outputs-panel";
import {
	canvasDocKey,
	type CanvasDocSelection,
	type CanvasMobilePane,
	type CanvasSearch,
	type CanvasWorkpieceMode,
	type CanvasWorkpieceSelection,
	type SidePanelView,
} from "@/lib/canvas-search";
import type { useWorkspacePresence } from "@/lib/workspace-presence";
import type { useCanvasChatState } from "./canvas-chat-column";
import { createCanvasDocActions } from "./canvas-doc-actions";
import { useCanvasWorkspaceMenu } from "./canvas-workspace-header";
import { useCanvasDocReconciliation } from "./use-canvas-doc-reconciliation";
import type {
	useCanvasLayoutState,
	useCanvasStageLayout,
} from "./use-canvas-layout";
import type { useCanvasShortcuts } from "./use-canvas-shortcuts";
import type { useCanvasStageState } from "./use-canvas-stage-state";
import { useCanvasTabActions } from "./use-canvas-tab-actions";
import type { useCanvasWorkspaceData } from "./use-canvas-workspace-data";
import { useCanvasWorkpieceEditor } from "./use-canvas-workpiece-editor";

export function useCanvasDocuments({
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
	closePanelView,
}: {
	queryClient: QueryClient;
	navigate: UseNavigateResult<"/workspace/$workspaceId">;
	canvasSearch: CanvasSearch;
	writeCanvasSearch: (next: CanvasSearch, replace?: boolean) => void;
	requestedWorkspaceId: string;
	requestedView: CanvasWorkpieceMode | undefined;
	requestedPane: CanvasMobilePane | undefined;
	requestedFocus: true | undefined;
	requestedDoc: CanvasWorkpieceSelection | null;
	requestedDocs: CanvasWorkpieceSelection[];
	workspaceParticipants: ReturnType<typeof useWorkspacePresence>;
	setRenamingItemKey: (key: string | null) => void;
	chatState: ReturnType<typeof useCanvasChatState>;
	layout: ReturnType<typeof useCanvasLayoutState>;
	stage: ReturnType<typeof useCanvasStageState>;
	data: ReturnType<typeof useCanvasWorkspaceData>;
	stageLayout: ReturnType<typeof useCanvasStageLayout>;
	shortcuts: ReturnType<typeof useCanvasShortcuts>;
	closePanelView: (view: SidePanelView) => void;
}) {
	const { setChatFocusRequest } = chatState;
	const {
		setResourceRailOpen,
		focusMode,
		setFocusMode,
		setMobilePane,
		mobilePane,
		narrow,
		phone,
		outputsPanelExpanded,
		transitionEnabled,
		setTransitionEnabled,
	} = layout;
	const {
		selectedDoc,
		setSelectedDoc,
		setNewEditorId,
		setMissingWorkpiece,
		openedDocs,
		setOpenedDocs,
		closedTabs,
		setClosedTabs,
		setStagePaneOpen,
		paneAskedRef,
		paneRequestKeyRef,
		pendingCloseRef,
		cancelPendingClose,
		openStagePane,
		noteUnaskedSelection,
		setEnteringKey,
		workpieceMode,
		setWorkpieceMode,
		closeStagedPreview,
		selectionRequestRef,
		mountedRef,
		primaryWorkpieceWorkspaceRef,
		openedDocsRef,
		updateOpenedDocs,
	} = stage;
	const {
		selectedWorkspace,
		workspaceId,
		operationalContext,
		canAttachEditor,
		canAuthorWorkspace,
		preferredAppId,
		outputLibrary,
		resources,
		gadgets,
		outputs,
		tabDetailsPending,
		outsideWorkspaceOutputIds,
		uploadedFiles,
		mediaFiles,
		linkedOutputEditors,
		outputEditors,
		outputEditorsReady,
		selectedApp,
		selectedHasOperations,
		selectedIsTasksApp,
		selectedDraftCount,
		selectedAppDataVisible,
		selectedMediaKind,
		selectedOutputKind,
		selectedOutput,
	} = data;
	const {
		showCanvasResources,
		showPane,
		togglePalettePane,
		enterFocusMode,
		canvasView,
		stageOpen,
	} = stageLayout;
	const { paletteOpen, paletteOpener, closePalette, leaveFocusMode } =
		shortcuts;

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
		paneAskedRef,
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
		gadgets,
		outputs,
		tabDetailsPending,
		outsideWorkspaceOutputIds,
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
		error: outputs.isError || gadgets.isError || resources.isError,
		onRetry: () => {
			if (outputs.isError) void outputs.refetch();
			if (gadgets.isError) void gadgets.refetch();
			if (resources.isError) void resources.refetch();
		},
		retrying: outputs.isFetching || gadgets.isFetching || resources.isFetching,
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

	const {
		closeStage,
		closeShownTab,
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
		closePanelView,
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
		editedOutputIds,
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
		selectedHasOperations,
		selectedIsTasksApp,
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
		selectedMediaKind,
		canAuthorWorkspace,
		workspaceId,
		selectedDoc,
		selectWorkpieceMode,
	});

	return {
		activeAppId: showSelectedGadget && stageOpen ? selectedDoc.id : undefined,
		removeUnavailableDocs,
		selectGadget,
		selectOutput,
		openChatOutput,
		openOutputsPanelItem,
		openNewOfficeEditor,
		selectWorkpieceMode,
		closeStage,
		closeCanvasDoc,
		closeOtherCanvasDocs,
		closeCanvasDocsToRight,
		closeAllCanvasDocs,
		selectCanvasTab,
		moveCanvasDoc,
		renameItemFor,
		breadcrumbTitle,
		breadcrumbItem,
		breadcrumbItemKey,
		opensInEditor,
		selectedEditedOutputId,
		selectedShareItem,
		selectedFileEditorKind,
		shownWorkpieceMode,
		editedOutputIds,
		gadgetTabs,
		showSelectedGadget,
		workpieceViewControls,
		workspaceMenuItems,
		files:
			workspaceId !== null
				? ({
						...outputsPanelList,
						canAuthorWorkspace,
						workspaceId,
						expanded: narrow || outputsPanelExpanded,
						requestedFolder: canvasSearch.folder,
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
		palette: paletteOpen
			? ({
					open: paletteOpen,
					onOpenChange: (open) => {
						if (!open) closePalette();
					},
					returnFocusTo: paletteOpener,
					workspaceName: selectedWorkspace?.name,
					workspaceActions: {
						closeTab: closeShownTab,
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
