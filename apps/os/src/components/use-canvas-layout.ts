import { useEffect, useState } from "react";
import {
	persistWorkspaceOutputsPanelExpanded,
	restoreWorkspaceOutputsPanelExpanded,
} from "@/components/workspace-outputs-model";
import {
	isSidePanelView,
	type CanvasMobilePane,
	type CanvasSearch,
	type CanvasWorkpieceSelection,
	type SidePanelView,
} from "@/lib/canvas-search";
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
import type { useCanvasStageState } from "./use-canvas-stage-state";
import type { useCanvasWorkspaceData } from "./use-canvas-workspace-data";

export function useCanvasLayoutState({
	requestedPane,
	requestedDoc,
	requestedFocus,
	requestedConversation,
}: {
	requestedPane: CanvasMobilePane | undefined;
	requestedDoc: CanvasWorkpieceSelection | null;
	requestedFocus: true | undefined;
	requestedConversation: string | undefined;
}) {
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
	const changeOutputsPanelExpanded = (expanded: boolean) => {
		setOutputsPanelExpanded(expanded);
		persistWorkspaceOutputsPanelExpanded(window.localStorage, expanded);
	};
	const [focusMode, setFocusMode] = useState(requestedFocus === true);
	const [mobilePane, setMobilePane] = useState<CanvasMobilePane>(
		requestedPane ?? (requestedDoc ? "workpiece" : "chat"),
	);
	const narrow = useCanvasNarrow();
	const phone = useCanvasMediaQuery(CANVAS_PHONE_QUERY);
	// Width/opacity motion is for the later reveal of the stage, never for the
	// first paint: it starts off on mount and arms once the document lists have
	// painted or on the first manual pane change, and pointer resizing switches
	// it off so the drag tracks the cursor.
	const [transitionEnabled, setTransitionEnabled] = useState(false);
	return {
		resourceRailOpen,
		setResourceRailOpen,
		chatCollapsed,
		setChatCollapsed,
		toggleChatCollapsed,
		outputsPanelExpanded,
		setOutputsPanelExpanded,
		changeOutputsPanelExpanded,
		focusMode,
		setFocusMode,
		// A narrow screen has no panel for them: the browser floats over the
		// chat and a side chat is a sheet on it.
		mobilePane:
			narrow && isSidePanelView(mobilePane) && mobilePane !== "person-browser"
				? "chat"
				: mobilePane,
		setMobilePane,
		narrow,
		phone,
		transitionEnabled,
		setTransitionEnabled,
	};
}

export function useCanvasStageLayout({
	canvasSearch,
	writeCanvasSearch,
	requestedDoc,
	requestedPane,
	leaveFocusMode,
	layout,
	stage,
	data,
	panelTabs,
}: {
	canvasSearch: CanvasSearch;
	writeCanvasSearch: (next: CanvasSearch, replace?: boolean) => void;
	requestedDoc: CanvasWorkpieceSelection | null;
	requestedPane: CanvasMobilePane | undefined;
	leaveFocusMode: () => void;
	layout: ReturnType<typeof useCanvasLayoutState>;
	stage: ReturnType<typeof useCanvasStageState>;
	data: ReturnType<typeof useCanvasWorkspaceData>;
	panelTabs: readonly SidePanelView[];
}) {
	const {
		resourceRailOpen,
		chatCollapsed,
		toggleChatCollapsed,
		outputsPanelExpanded,
		setOutputsPanelExpanded,
		changeOutputsPanelExpanded,
		focusMode,
		setFocusMode,
		mobilePane,
		setMobilePane,
		narrow,
		setResourceRailOpen,
		setTransitionEnabled,
	} = layout;
	const {
		selectedDoc,
		missingWorkpiece,
		stagePaneOpen,
		openStagePane,
		closeStagedPreview,
	} = stage;
	const {
		workspaceDetail,
		workspaceId,
		documentsLoaded,
		documentCount,
		itemLoadError,
	} = data;

	const showCanvasResources = () => {
		setTransitionEnabled(true);
		openStagePane();
		setFocusMode(false);
		setResourceRailOpen(true);
		setMobilePane("resources");
		writeCanvasSearch({ ...canvasSearch, pane: "resources", focus: undefined });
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
	const enterFocusMode = () => {
		setFocusMode(true);
		setResourceRailOpen(false);
		setMobilePane("workpiece");
		writeCanvasSearch({ ...canvasSearch, pane: "workpiece", focus: true });
	};

	const unresolvedWorkpiece =
		missingWorkpiece && missingWorkpiece.workspaceId === workspaceId
			? missingWorkpiece
			: null;
	const simpleMode = isCanvasSimpleMode({
		documentsLoaded,
		documentCount,
		requestedDoc,
		requestedPane,
		unresolvedWorkpiece: unresolvedWorkpiece?.doc ?? null,
	});

	const workspaceMissing =
		workspaceDetail.data !== undefined && workspaceId === null;
	const canvasView = canvasColumnView({
		pane: mobilePane,
		panelTabs,
		libraryOpen: resourceRailOpen,
		hasSelection: selectedDoc !== null,
		unresolvedWorkpiece: unresolvedWorkpiece !== null || itemLoadError !== null,
		workspaceMissing,
	});
	// A linked file already has a place in the layout, even before the lists
	// resolve it to a tab. Keep the chat the same width across that handoff.
	const linkedFilePending = requestedDoc !== null && canvasView === null;
	/*
	 * One closed state for the side panel: nothing to show in it, or a panel
	 * the person closed. A phone shows one pane at a time instead, and a notice
	 * the panel has to deliver keeps it open.
	 */
	const stageOpen =
		closeStagedPreview !== null ||
		(!simpleMode &&
			(canvasView !== null || linkedFilePending) &&
			(narrow ||
				stagePaneOpen ||
				focusMode ||
				workspaceMissing ||
				itemLoadError !== null ||
				unresolvedWorkpiece !== null));
	const {
		chatCollapsedActive,
		visibleMobilePane,
		chatHidden,
		filesVisible,
		filesCover,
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
	return {
		showCanvasResources,
		showPane,
		togglePalettePane,
		enterFocusMode,
		unresolvedWorkpiece,
		simpleMode,
		canvasView,
		stageOpen,
		chatCollapsedActive,
		visibleMobilePane,
		chatHidden,
		filesVisible,
		filesCover,
		filesPanel,
		sidePanel,
		resizingPanel,
	};
}
