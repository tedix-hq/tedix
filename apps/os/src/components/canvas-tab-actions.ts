import type { Dispatch, RefObject, SetStateAction } from "react";
import {
	canvasDocKey,
	isSidePanelView,
	type CanvasWorkpieceSelection,
	type CanvasSearch,
	type CanvasMobilePane,
	type CanvasWorkpieceMode,
} from "@/lib/canvas-search";
import {
	persistCanvasStageClosed,
	CANVAS_STAGE_CLOSE_SETTLE_MS,
	canvasMotionReduced,
	type canvasColumnView,
} from "./canvas-layout-state";
import { nextCanvasDocAfterClose } from "./canvas-docs";

export type CanvasTabActionOptions = {
	requestedWorkspaceId: string;
	canvasSearch: CanvasSearch;
	selectedDoc: CanvasWorkpieceSelection | null;
	setSelectedDoc: Dispatch<SetStateAction<CanvasWorkpieceSelection | null>>;
	setResourceRailOpen: Dispatch<SetStateAction<boolean>>;
	focusMode: boolean;
	setFocusMode: Dispatch<SetStateAction<boolean>>;
	setMobilePane: Dispatch<SetStateAction<CanvasMobilePane>>;
	openedDocs: CanvasWorkpieceSelection[];
	setOpenedDocs: Dispatch<SetStateAction<CanvasWorkpieceSelection[]>>;
	closedTabs: ReadonlyMap<string, readonly CanvasWorkpieceSelection[]>;
	setClosedTabs: Dispatch<
		SetStateAction<ReadonlyMap<string, readonly CanvasWorkpieceSelection[]>>
	>;
	narrow: boolean;
	setStagePaneOpen: Dispatch<SetStateAction<boolean>>;
	pendingCloseRef: RefObject<{
		key: string;
		timer: ReturnType<typeof setTimeout>;
	} | null>;
	cancelPendingClose: () => void;
	setChatFocusRequest: Dispatch<SetStateAction<number>>;
	setWorkpieceMode: Dispatch<SetStateAction<CanvasWorkpieceMode>>;
	closeStagedPreview: (() => void) | null;
	transitionEnabled: boolean;
	setTransitionEnabled: Dispatch<SetStateAction<boolean>>;
	selectionRequestRef: RefObject<number>;
	primaryWorkpieceWorkspaceRef: RefObject<string | null>;
	openedDocsRef: RefObject<CanvasWorkpieceSelection[]>;
	writeCanvasSearch: (next: CanvasSearch, replace?: boolean) => void;
	updateOpenedDocs: (
		update: (current: CanvasWorkpieceSelection[]) => CanvasWorkpieceSelection[],
	) => void;
	workspaceId: string | null;
	openedDocsSearch: (
		docs: readonly CanvasWorkpieceSelection[],
	) => string | undefined;
	openCanvasDoc: (
		doc: CanvasWorkpieceSelection,
		mode?: CanvasWorkpieceMode,
	) => void;
	showPane: (pane: CanvasMobilePane) => void;
	canvasView: ReturnType<typeof canvasColumnView>;
	stageOpen: boolean;
};

export function createCanvasStageActions({
	requestedWorkspaceId,
	canvasSearch,
	selectedDoc,
	setResourceRailOpen,
	setMobilePane,
	narrow,
	setStagePaneOpen,
	setChatFocusRequest,
	closeStagedPreview,
	setTransitionEnabled,
	writeCanvasSearch,
	showPane,
	canvasView,
}: CanvasTabActionOptions) {
	const closeStagePane = (closedOn: string) => {
		setTransitionEnabled(true);
		setStagePaneOpen(false);
		persistCanvasStageClosed(
			window.localStorage,
			requestedWorkspaceId,
			closedOn,
		);
	};
	/**
	 * The Close button and Esc: the chat takes the room and the tabs stay as
	 * they are. The Overview, Work, Agents, the live browser and a side chat
	 * step aside for the open item, so opening the panel again shows that item. A phone goes back to its list.
	 */
	const closeStage = () => {
		if (closeStagedPreview) {
			closeStagedPreview();
			return;
		}
		if (narrow) {
			showPane("files");
			return;
		}
		if (
			canvasView === "library" ||
			canvasView === "work" ||
			canvasView === "agents" ||
			isSidePanelView(canvasView)
		) {
			setResourceRailOpen(false);
			setMobilePane(selectedDoc ? "workpiece" : "chat");
			writeCanvasSearch({ ...canvasSearch, pane: undefined });
		} else if (selectedDoc) {
			writeCanvasSearch({ ...canvasSearch, pane: undefined }, true);
		}
		if (selectedDoc) closeStagePane(canvasDocKey(selectedDoc));
		setChatFocusRequest((request) => request + 1);
	};
	return { closeStage, closeStagePane };
}

export function createCanvasTabCloseActions(
	{
		pendingCloseRef,
		openedDocsRef,
		stageOpen,
		narrow,
		focusMode,
		cancelPendingClose,
		transitionEnabled,
		setChatFocusRequest,
		canvasView,
	}: CanvasTabActionOptions,
	closeStagePane: (closedOn: string) => void,
	{
		removeCanvasDoc,
		removeCanvasDocs,
	}: ReturnType<typeof createCanvasTabRemovalActions>,
	removeCanvasDocRef: RefObject<(key: string) => void>,
) {
	const closeCanvasDoc = (closingKey: string) => {
		if (pendingCloseRef.current?.key === closingKey) return;
		const lastTab =
			openedDocsRef.current.length === 1 &&
			canvasDocKey(openedDocsRef.current[0]!) === closingKey;
		if (
			lastTab &&
			stageOpen &&
			!narrow &&
			!focusMode &&
			!isSidePanelView(canvasView)
		) {
			// The pane closes around the item, and the tab goes once it is out of
			// sight, so nothing else swaps in on the way.
			cancelPendingClose();
			const animated = transitionEnabled && !canvasMotionReduced();
			closeStagePane("");
			setChatFocusRequest((request) => request + 1);
			if (animated) {
				pendingCloseRef.current = {
					key: closingKey,
					timer: setTimeout(() => {
						pendingCloseRef.current = null;
						if (
							openedDocsRef.current.some(
								(doc) => canvasDocKey(doc) === closingKey,
							)
						) {
							removeCanvasDocRef.current(closingKey);
						}
					}, CANVAS_STAGE_CLOSE_SETTLE_MS),
				};
				return;
			}
		}
		removeCanvasDoc(closingKey);
	};

	const closeOtherCanvasDocs = (keepKey: string) => {
		removeCanvasDocs(
			new Set(
				openedDocsRef.current
					.map(canvasDocKey)
					.filter((key) => key !== keepKey),
			),
			keepKey,
		);
	};
	const closeCanvasDocsToRight = (key: string) => {
		const keys = openedDocsRef.current.map(canvasDocKey);
		const index = keys.indexOf(key);
		if (index >= 0) removeCanvasDocs(new Set(keys.slice(index + 1)));
	};
	const closeAllCanvasDocs = () => {
		const keys = openedDocsRef.current.map(canvasDocKey);
		if (keys.length === 1) closeCanvasDoc(keys[0]!);
		else removeCanvasDocs(new Set(keys));
	};
	return {
		closeCanvasDoc,
		closeOtherCanvasDocs,
		closeCanvasDocsToRight,
		closeAllCanvasDocs,
	};
}

export function createCanvasTabRemovalActions({
	openedDocsRef,
	cancelPendingClose,
	selectedDoc,
	workspaceId,
	setClosedTabs,
	setOpenedDocs,
	writeCanvasSearch,
	canvasSearch,
	openedDocsSearch,
	selectionRequestRef,
	setSelectedDoc,
	setWorkpieceMode,
	primaryWorkpieceWorkspaceRef,
	setResourceRailOpen,
	setMobilePane,
	setFocusMode,
	canvasView,
}: CanvasTabActionOptions) {
	// Closing a file behind the browser or a side chat leaves those in front.
	const panelView = isSidePanelView(canvasView) ? canvasView : null;
	const removeCanvasDocs = (closing: ReadonlySet<string>, keepKey?: string) => {
		const current = openedDocsRef.current;
		const remaining = current.filter((doc) => !closing.has(canvasDocKey(doc)));
		const removed = current.filter((doc) => closing.has(canvasDocKey(doc)));
		if (removed.length === 0) return;
		cancelPendingClose();
		const selectedKey = selectedDoc ? canvasDocKey(selectedDoc) : null;
		const nextSelected = keepKey
			? (remaining.find((doc) => canvasDocKey(doc) === keepKey) ?? null)
			: (nextCanvasDocAfterClose(current, closing, selectedKey) ??
				remaining[0] ??
				null);
		if (workspaceId) {
			const active = removed.findIndex(
				(doc) => canvasDocKey(doc) === selectedKey,
			);
			if (active >= 0) removed.push(...removed.splice(active, 1));
			setClosedTabs((history) =>
				new Map(history).set(
					workspaceId,
					[
						...(history.get(workspaceId) ?? []).filter(
							(doc) => !closing.has(canvasDocKey(doc)),
						),
						...removed,
					].slice(-20),
				),
			);
		}
		openedDocsRef.current = remaining;
		setOpenedDocs(remaining);
		if (
			(nextSelected && canvasDocKey(nextSelected) === selectedKey) ||
			(!keepKey && !selectedKey && remaining.length > 0)
		) {
			writeCanvasSearch({
				...canvasSearch,
				workpieces: openedDocsSearch(remaining),
			});
			return;
		}
		selectionRequestRef.current += 1;
		setSelectedDoc(nextSelected);
		setWorkpieceMode("workpiece");
		if (nextSelected === null) {
			// Closing every tab is a choice; the first-open default stays away.
			primaryWorkpieceWorkspaceRef.current = workspaceId;
			setResourceRailOpen(false);
			setMobilePane(panelView ?? "chat");
			setFocusMode(false);
			writeCanvasSearch(panelView ? { pane: panelView } : {});
		} else {
			setMobilePane(panelView ?? "workpiece");
			setResourceRailOpen(false);
			setFocusMode(false);
			writeCanvasSearch({
				workpiece: canvasDocKey(nextSelected),
				workpieces: openedDocsSearch(remaining),
				pane: panelView ?? "workpiece",
			});
		}
	};
	const removeCanvasDoc = (key: string) => removeCanvasDocs(new Set([key]));
	return { removeCanvasDoc, removeCanvasDocs };
}

export function createCanvasTabNavigationActions({
	closeStagedPreview,
	selectionRequestRef,
	openCanvasDoc,
	openedDocsRef,
	selectedDoc,
	workspaceId,
	closedTabs,
	openedDocs,
	pendingCloseRef,
	setClosedTabs,
	updateOpenedDocs,
	writeCanvasSearch,
	canvasSearch,
	openedDocsSearch,
}: CanvasTabActionOptions) {
	const selectCanvasTab = (doc: CanvasWorkpieceSelection) => {
		closeStagedPreview?.();
		selectionRequestRef.current += 1;
		openCanvasDoc(doc);
	};
	const selectAdjacentCanvasTab = (direction: -1 | 1) => {
		const tabs = openedDocsRef.current;
		if (tabs.length < 2) return;
		const key = selectedDoc ? canvasDocKey(selectedDoc) : null;
		const index = tabs.findIndex((doc) => canvasDocKey(doc) === key);
		const next =
			index < 0
				? direction === 1
					? 0
					: tabs.length - 1
				: (index + direction + tabs.length) % tabs.length;
		selectCanvasTab(tabs[next]!);
	};
	const selectCanvasTabAt = (index: number) => {
		const doc = openedDocsRef.current[index];
		if (doc) selectCanvasTab(doc);
	};
	const reopenCandidate = workspaceId
		? closedTabs
				.get(workspaceId)
				?.findLast(
					(doc) =>
						!openedDocs.some(
							(open) => canvasDocKey(open) === canvasDocKey(doc),
						),
				)
		: undefined;
	const reopenCanvasTab = () => {
		const pending = pendingCloseRef.current;
		const closingTab =
			pending &&
			openedDocsRef.current.find((doc) => canvasDocKey(doc) === pending.key);
		if (closingTab) {
			selectCanvasTab(closingTab);
			return;
		}
		if (!workspaceId || !reopenCandidate) return;
		const key = canvasDocKey(reopenCandidate);
		setClosedTabs((history) =>
			new Map(history).set(
				workspaceId,
				(history.get(workspaceId) ?? []).filter(
					(doc) => canvasDocKey(doc) !== key,
				),
			),
		);
		selectCanvasTab(reopenCandidate);
	};
	const moveCanvasDoc = (key: string, beforeKey: string) => {
		const current = openedDocsRef.current;
		const from = current.findIndex((doc) => canvasDocKey(doc) === key);
		const to = current.findIndex((doc) => canvasDocKey(doc) === beforeKey);
		if (from < 0 || to < 0 || from === to) return;
		const next = [...current];
		const [moved] = next.splice(from, 1);
		next.splice(to, 0, moved!);
		updateOpenedDocs(() => next);
		writeCanvasSearch({
			...canvasSearch,
			workpieces: openedDocsSearch(next),
		});
	};

	return {
		selectCanvasTab,
		selectAdjacentCanvasTab,
		selectCanvasTabAt,
		reopenCandidate,
		reopenCanvasTab,
		moveCanvasDoc,
	};
}
