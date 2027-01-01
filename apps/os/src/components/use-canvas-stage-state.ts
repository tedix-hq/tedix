import { useCallback, useEffect, useRef, useState } from "react";
import {
	canvasDocKey,
	type CanvasMobilePane,
	type CanvasWorkpieceMode,
	type CanvasWorkpieceSelection,
} from "@/lib/canvas-search";
import type { OutputLinkFailure } from "@/lib/use-workspace-tab-details";
import {
	persistCanvasStageClosed,
	restoreCanvasStageClosed,
} from "./canvas-layout-state";

export type MissingWorkpiece = {
	workspaceId: string;
	doc: CanvasWorkpieceSelection;
	reason?: OutputLinkFailure;
};

export function useCanvasStageState(
	requestedWorkspaceId: string,
	requestedDoc: CanvasWorkpieceSelection | null,
	requestedView: CanvasWorkpieceMode | undefined,
	requestedPane: CanvasMobilePane | undefined,
) {
	const [selectedDoc, setSelectedDoc] =
		useState<CanvasWorkpieceSelection | null>(null);
	const [newEditorId, setNewEditorId] = useState<string | null>(null);
	// An unresolvable URL selection, remembered against the workspace it failed
	// in so that switching workspaces cannot leave a stale notice behind.
	const [missingWorkpiece, setMissingWorkpiece] =
		useState<MissingWorkpiece | null>(null);
	const [addSourceOpen, setAddSourceOpen] = useState(false);
	// The open app's status and actions render into the tab row, so the app
	// view keeps one toolbar instead of stacking a second one under the tabs.
	const [workpieceActionsSlot, setWorkpieceActionsSlot] =
		useState<HTMLDivElement | null>(null);
	// The open app or file's own Share button opens this copy of the dialog.
	const [focusShareOpen, setFocusShareOpen] = useState(false);
	const [openedDocs, setOpenedDocs] = useState<CanvasWorkpieceSelection[]>([]);
	const [closedTabs, setClosedTabs] = useState<
		ReadonlyMap<string, readonly CanvasWorkpieceSelection[]>
	>(() => new Map());
	// The item pane beside the chat. Closing it keeps the tabs and the selected
	// item mounted, so opening it again shows the same thing at once.
	const [stagePaneOpen, setStagePaneOpen] = useState(() => {
		const closedOn = restoreCanvasStageClosed(
			window.localStorage,
			requestedWorkspaceId,
		);
		return (
			closedOn === null ||
			(requestedDoc !== null &&
				(requestedPane === "workpiece" ||
					canvasDocKey(requestedDoc) !== closedOn))
		);
	});
	// Closing the pane takes `pane` out of the URL, so a URL that asks for the
	// item again (a link from Home or Search) opens it, while a reload does not.
	const paneAskedRef = useRef(false);
	// The item the URL last asked for. A different one opens the pane; the same
	// one (a reload, a conversation change) leaves the pane as the person set it.
	const paneRequestKeyRef = useRef<string | null>(
		requestedDoc
			? canvasDocKey(requestedDoc)
			: restoreCanvasStageClosed(window.localStorage, requestedWorkspaceId),
	);
	const paneWorkspaceRef = useRef(requestedWorkspaceId);
	const pendingCloseRef = useRef<{
		key: string;
		timer: ReturnType<typeof setTimeout>;
	} | null>(null);
	const cancelPendingClose = useCallback(() => {
		if (pendingCloseRef.current) clearTimeout(pendingCloseRef.current.timer);
		pendingCloseRef.current = null;
	}, []);
	const openStagePane = useCallback(() => {
		setStagePaneOpen(true);
		persistCanvasStageClosed(window.localStorage, requestedWorkspaceId, null);
	}, [requestedWorkspaceId]);
	/**
	 * An item the page selected by itself; it never opens a closed pane.
	 * Returns the `pane` its URL may carry.
	 */
	const noteUnaskedSelection = useCallback(
		(key: string): "workpiece" | undefined => {
			paneRequestKeyRef.current = key;
			if (
				restoreCanvasStageClosed(window.localStorage, requestedWorkspaceId) ===
				null
			)
				return "workpiece";
			persistCanvasStageClosed(window.localStorage, requestedWorkspaceId, key);
			return undefined;
		},
		[requestedWorkspaceId],
	);
	// The newly opened item whose content fades in once.
	const [enteringKey, setEnteringKey] = useState<string | null>(null);
	const [workpieceMode, setWorkpieceMode] = useState<CanvasWorkpieceMode>(
		requestedView ?? "workpiece",
	);
	const [stagedPreviewTarget, setStagedPreviewTarget] =
		useState<HTMLDivElement | null>(null);
	const [closeStagedPreview, setCloseStagedPreview] = useState<
		(() => void) | null
	>(null);
	const onStagedPreviewChange = useCallback((close: (() => void) | null) => {
		setCloseStagedPreview(() => close);
	}, []);
	const selectionRequestRef = useRef(0);
	const mountedRef = useRef(true);
	useEffect(
		() => () => {
			mountedRef.current = false;
			cancelPendingClose();
		},
		[cancelPendingClose],
	);
	// Another workspace has its own remembered pane; it appears without motion.
	useEffect(() => {
		if (paneWorkspaceRef.current === requestedWorkspaceId) return;
		paneWorkspaceRef.current = requestedWorkspaceId;
		cancelPendingClose();
		const closedOn = restoreCanvasStageClosed(
			window.localStorage,
			requestedWorkspaceId,
		);
		paneRequestKeyRef.current = closedOn;
		paneAskedRef.current = false;
		setStagePaneOpen(closedOn === null);
	}, [cancelPendingClose, requestedWorkspaceId]);
	const primaryWorkpieceWorkspaceRef = useRef<string | null>(null);
	const openedDocsRef = useRef<CanvasWorkpieceSelection[]>([]);
	const updateOpenedDocs = useCallback(
		(
			update: (
				current: CanvasWorkpieceSelection[],
			) => CanvasWorkpieceSelection[],
		) => {
			setOpenedDocs((current) => {
				const next = update(current);
				openedDocsRef.current = next;
				return next;
			});
		},
		[],
	);
	const stageContentRef = useRef<HTMLDivElement>(null);
	return {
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
		paneAskedRef,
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
	};
}
