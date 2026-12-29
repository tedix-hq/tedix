import type { QueryClient } from "@tanstack/react-query";
import {
	useEffect,
	type Dispatch,
	type RefObject,
	type SetStateAction,
} from "react";
import {
	persistCanvasPhonePane,
	restoreCanvasPhonePane,
} from "@/lib/canvas-phone-pane";
import {
	canvasDocKey,
	type CanvasMobilePane,
	type CanvasSearch,
	type CanvasWorkpieceMode,
	type CanvasWorkpieceSelection,
} from "@/lib/canvas-search";
import {
	fetchGadgetDetail,
	linkedOutputIdFromManifest,
	primaryCanvasDoc,
} from "./canvas-docs";
import type { useCanvasWorkspaceData } from "./use-canvas-workspace-data";

export function useCanvasWorkspaceEntry({
	gadgets,
	mountedRef,
	narrow,
	noteUnaskedSelection,
	outputEditors,
	outputs,
	preferredAppId,
	primaryWorkpieceWorkspaceRef,
	queryClient,
	requestedConversation,
	requestedDoc,
	requestedPane,
	selectionRequestRef,
	setFocusMode,
	setMobilePane,
	setResourceRailOpen,
	setSelectedDoc,
	setWorkpieceMode,
	updateOpenedDocs,
	workspaceId,
	writeCanvasSearch,
}: {
	gadgets: ReturnType<typeof useCanvasWorkspaceData>["gadgets"]["data"];
	mountedRef: RefObject<boolean>;
	narrow: boolean;
	noteUnaskedSelection: (key: string) => void;
	outputEditors: ReadonlyMap<string, string>;
	outputs: ReturnType<typeof useCanvasWorkspaceData>["outputs"]["data"];
	preferredAppId: string | undefined;
	primaryWorkpieceWorkspaceRef: RefObject<string | null>;
	queryClient: QueryClient;
	requestedConversation: string | undefined;
	requestedDoc: CanvasWorkpieceSelection | null;
	requestedPane: CanvasMobilePane | undefined;
	selectionRequestRef: RefObject<number>;
	setFocusMode: Dispatch<SetStateAction<boolean>>;
	setMobilePane: Dispatch<SetStateAction<CanvasMobilePane>>;
	setResourceRailOpen: Dispatch<SetStateAction<boolean>>;
	setSelectedDoc: Dispatch<SetStateAction<CanvasWorkpieceSelection | null>>;
	setWorkpieceMode: Dispatch<SetStateAction<CanvasWorkpieceMode>>;
	updateOpenedDocs: (
		update: (current: CanvasWorkpieceSelection[]) => CanvasWorkpieceSelection[],
	) => void;
	workspaceId: string | null;
	writeCanvasSearch: (next: CanvasSearch, replace?: boolean) => void;
}) {
	// A phone shows one tab at a time, so it remembers which one per workspace:
	// every tab the URL names is saved, and a bare workspace URL reopens it.
	useEffect(() => {
		if (!narrow || workspaceId === null) return;
		if (requestedPane !== undefined) {
			persistCanvasPhonePane(window.localStorage, workspaceId, requestedPane);
			return;
		}
		// A link to a chat opens that chat, whatever was open last.
		if (requestedDoc || requestedConversation) return;
		// Chat is where a bare URL already lands once nothing opens by itself
		// (see the next effect), so only Files needs writing.
		if (restoreCanvasPhonePane(window.localStorage, workspaceId) !== "files") {
			return;
		}
		setMobilePane("files");
		setResourceRailOpen(false);
		writeCanvasSearch({ pane: "files" }, true);
	}, [
		narrow,
		requestedConversation,
		requestedDoc,
		requestedPane,
		workspaceId,
		writeCanvasSearch,
	]);

	// Keep explicit URL panes intact. On a bare URL, wait for both lists and
	// open the workspace's default app if one is set. The ref prevents reopening
	// an item the user deliberately closed.
	useEffect(() => {
		if (
			requestedDoc ||
			requestedPane !== undefined ||
			workspaceId === null ||
			!gadgets ||
			!outputs ||
			primaryWorkpieceWorkspaceRef.current === workspaceId
		) {
			return;
		}
		// A phone that last had Chat or Files open goes back there instead.
		if (narrow) {
			if (requestedConversation) return;
			const remembered = restoreCanvasPhonePane(
				window.localStorage,
				workspaceId,
			);
			if (remembered === "chat" || remembered === "files") return;
		}
		// An empty workspace keeps its chat-first layout until something arrives.
		if (!gadgets.items.length && !outputs.items.length) return;
		const primary = primaryCanvasDoc(gadgets.items, preferredAppId);
		primaryWorkpieceWorkspaceRef.current = workspaceId;
		if (!primary) return;
		selectionRequestRef.current += 1;
		noteUnaskedSelection(canvasDocKey(primary));
		setSelectedDoc(primary);
		updateOpenedDocs(() => [primary]);
		setWorkpieceMode("workpiece");
		setFocusMode(false);
		setResourceRailOpen(false);
		setMobilePane("workpiece");
		writeCanvasSearch(
			{ workpiece: canvasDocKey(primary), pane: "workpiece" },
			true,
		);
		if (primary.type !== "gadget") return;
		// An app whose entry is one of this workspace's outputs opens in that
		// output's editor, exactly as clicking it in Resources does.
		const request = selectionRequestRef.current;
		const outputItems = outputs.items;
		const stillWanted = () =>
			mountedRef.current && selectionRequestRef.current === request;
		void fetchGadgetDetail(queryClient, workspaceId, primary.id, stillWanted)
			.then((detail) => {
				if (!stillWanted()) return;
				const linkedOutputId = linkedOutputIdFromManifest(
					detail.currentRevision?.manifest,
				);
				const linked = outputItems.find(
					(output) => output.id === linkedOutputId,
				);
				if (!linked) return;
				const editorId = outputEditors.get(linked.id);
				if (editorId === primary.id) return;
				const doc: CanvasWorkpieceSelection = editorId
					? { type: "gadget", id: editorId }
					: { type: "output", id: linked.id, linkedGadgetId: primary.id };
				noteUnaskedSelection(canvasDocKey(doc));
				setSelectedDoc(doc);
				updateOpenedDocs(() => [doc]);
				writeCanvasSearch(
					{ workpiece: canvasDocKey(doc), pane: "workpiece" },
					true,
				);
			})
			.catch(() => {
				// The app's own view stays open; its detail query surfaces the failure.
			});
	}, [
		preferredAppId,
		gadgets,
		narrow,
		noteUnaskedSelection,
		outputEditors,
		outputs,
		queryClient,
		requestedConversation,
		requestedDoc,
		requestedPane,
		updateOpenedDocs,
		workspaceId,
		writeCanvasSearch,
	]);
}
