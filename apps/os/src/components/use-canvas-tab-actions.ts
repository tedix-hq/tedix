import { useEffect, useRef } from "react";
import {
	canvasDocKey,
	isSidePanelView,
	type SidePanelView,
} from "@/lib/canvas-search";
import {
	createCanvasStageActions,
	createCanvasTabCloseActions,
	createCanvasTabNavigationActions,
	createCanvasTabRemovalActions,
	type CanvasTabActionOptions,
} from "./canvas-tab-actions";
import {
	useCanvasStageEscape,
	useCanvasTabShortcuts,
} from "./use-canvas-shortcuts";

export function useCanvasTabActions(
	options: CanvasTabActionOptions & {
		paletteOpen: boolean;
		togglePalettePane: (pane: "chat" | "files") => void;
		closePanelView: (view: SidePanelView) => void;
	},
) {
	const {
		canvasView,
		closePanelView,
		focusMode,
		narrow,
		openedDocs,
		paletteOpen,
		pendingCloseRef,
		selectedDoc,
		stageOpen,
		togglePalettePane,
		workspaceId,
	} = options;
	const { closeStage, closeStagePane } = createCanvasStageActions(options);
	useCanvasStageEscape(
		stageOpen && !narrow && !focusMode && !paletteOpen,
		closeStage,
	);

	const removal = createCanvasTabRemovalActions(options);
	const removeCanvasDocRef = useRef(removal.removeCanvasDoc);
	useEffect(() => {
		removeCanvasDocRef.current = removal.removeCanvasDoc;
	});

	const closeActions = createCanvasTabCloseActions(
		options,
		closeStagePane,
		removal,
		removeCanvasDocRef,
	);
	const navigationActions = createCanvasTabNavigationActions(options);
	/** The tab in front: the browser, the side chat or the open item. */
	const closeShownTab = isSidePanelView(canvasView)
		? () => closePanelView(canvasView)
		: selectedDoc
			? () => closeActions.closeCanvasDoc(canvasDocKey(selectedDoc))
			: undefined;
	useCanvasTabShortcuts({
		workspaceId,
		paletteOpen,
		togglePalettePane,
		narrow,
		stageOpen,
		reopenCandidate: navigationActions.reopenCandidate,
		pendingCloseRef,
		reopenCanvasTab: navigationActions.reopenCanvasTab,
		openedDocs,
		selectAdjacentCanvasTab: navigationActions.selectAdjacentCanvasTab,
		closeShownTab,
		selectCanvasTabAt: navigationActions.selectCanvasTabAt,
	});

	return { closeStage, closeShownTab, ...closeActions, ...navigationActions };
}
