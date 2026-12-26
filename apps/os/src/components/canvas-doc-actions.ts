import {
	canvasDocsSearchValue,
	canvasDocKey,
	type CanvasWorkpieceSelection,
	type CanvasWorkpieceMode,
	type CanvasMobilePane,
	type CanvasSearch,
} from "@/lib/canvas-search";
import { canvasOutputsQueryOptions } from "@/lib/query-options/workspaces";
import { fetchGadgetDetail, linkedOutputIdFromManifest } from "./canvas-docs";
import type { QueryClient } from "@tanstack/react-query";
import type { UseNavigateResult } from "@tanstack/react-router";
import type { SetStateAction, Dispatch, RefObject } from "react";
import type { useCanvasWorkspaceData } from "./use-canvas-workspace-data";

export function createCanvasDocActions({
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
}: {
	queryClient: QueryClient;
	navigate: UseNavigateResult<"/workspace/$workspaceId">;
	setSelectedDoc: Dispatch<SetStateAction<CanvasWorkpieceSelection | null>>;
	setNewEditorId: Dispatch<SetStateAction<string | null>>;
	setMissingWorkpiece: Dispatch<
		SetStateAction<{
			workspaceId: string;
			doc: CanvasWorkpieceSelection;
		} | null>
	>;
	setResourceRailOpen: Dispatch<SetStateAction<boolean>>;
	setFocusMode: Dispatch<SetStateAction<boolean>>;
	setMobilePane: Dispatch<SetStateAction<CanvasMobilePane>>;
	paneRequestKeyRef: RefObject<string | null>;
	pendingCloseRef: RefObject<{
		key: string;
		timer: ReturnType<typeof setTimeout>;
	} | null>;
	cancelPendingClose: () => void;
	openStagePane: () => void;
	setEnteringKey: Dispatch<SetStateAction<string | null>>;
	setWorkpieceMode: Dispatch<SetStateAction<CanvasWorkpieceMode>>;
	closeStagedPreview: (() => void) | null;
	selectionRequestRef: RefObject<number>;
	mountedRef: RefObject<boolean>;
	openedDocsRef: RefObject<CanvasWorkpieceSelection[]>;
	writeCanvasSearch: (next: CanvasSearch, replace?: boolean) => void;
	updateOpenedDocs: (
		update: (current: CanvasWorkpieceSelection[]) => CanvasWorkpieceSelection[],
	) => void;
	workspaceId: string | null;
	outputs: ReturnType<typeof useCanvasWorkspaceData>["outputs"];
	outputEditors: Map<string, string>;
}) {
	/** The `workpieces` value for a tab list -- single tabs travel as `workpiece` alone. */
	const openedDocsSearch = (docs: readonly CanvasWorkpieceSelection[]) =>
		canvasDocsSearchValue(docs);

	const openCanvasDoc = (
		doc: CanvasWorkpieceSelection,
		mode: CanvasWorkpieceMode = "workpiece",
	) => {
		setNewEditorId(null);
		if (pendingCloseRef.current?.key === canvasDocKey(doc))
			cancelPendingClose();
		paneRequestKeyRef.current = canvasDocKey(doc);
		openStagePane();
		setEnteringKey(
			openedDocsRef.current.some(
				(candidate) => canvasDocKey(candidate) === canvasDocKey(doc),
			)
				? null
				: canvasDocKey(doc),
		);
		setMissingWorkpiece(null);
		setSelectedDoc(doc);
		setWorkpieceMode(mode);
		updateOpenedDocs((current) =>
			current.some((candidate) => canvasDocKey(candidate) === canvasDocKey(doc))
				? current
				: [...current, doc],
		);
		setResourceRailOpen(false);
		setMobilePane("workpiece");
		setFocusMode(false);
		const alreadyOpen = openedDocsRef.current.some(
			(candidate) => canvasDocKey(candidate) === canvasDocKey(doc),
		);
		writeCanvasSearch({
			workpiece: canvasDocKey(doc),
			view: mode === "workpiece" ? undefined : mode,
			workpieces: openedDocsSearch(
				alreadyOpen ? openedDocsRef.current : [...openedDocsRef.current, doc],
			),
			pane: "workpiece",
		});
	};

	const selectGadget = async (gadgetId: string, mode?: CanvasWorkpieceMode) => {
		closeStagedPreview?.();
		if (workspaceId === null) return;
		const request = ++selectionRequestRef.current;
		openCanvasDoc({ type: "gadget", id: gadgetId }, mode);
		const stillWanted = () =>
			mountedRef.current && selectionRequestRef.current === request;
		try {
			const [detail, outputList] = await Promise.all([
				fetchGadgetDetail(queryClient, workspaceId, gadgetId, stillWanted),
				queryClient.fetchQuery(canvasOutputsQueryOptions(workspaceId)),
			]);
			if (!stillWanted()) return;
			const linkedOutputId = linkedOutputIdFromManifest(
				detail.currentRevision?.manifest,
			);
			const linkedOutput = outputList.items.find(
				(output) => output.id === linkedOutputId,
			);
			const editorId = linkedOutput && outputEditors.get(linkedOutput.id);
			if (linkedOutput && editorId !== gadgetId) {
				openCanvasDoc(
					editorId
						? { type: "gadget", id: editorId }
						: { type: "output", id: linkedOutput.id, linkedGadgetId: gadgetId },
				);
			}
		} catch {
			// The generic Gadget manifest editor remains the safe fallback; its
			// detail query will surface the original failure in the stage.
		}
	};

	const selectOutput = (outputId: string) => {
		closeStagedPreview?.();
		const gadgetId = outputEditors.get(outputId);
		if (gadgetId) {
			void selectGadget(gadgetId);
			return;
		}
		selectionRequestRef.current += 1;
		openCanvasDoc({ type: "output", id: outputId });
	};

	/**
	 * Open an output named in this Workspace's chat in the editor pane, as a
	 * new tab beside the ones already open. A just-created output may not be
	 * in the cached list yet, and the URL reconciliation drops a workpiece the
	 * list does not hold, so an unknown id refreshes the list first. An output
	 * of another Workspace keeps the standalone page when it was clicked
	 * (`leaveIfElsewhere`) and is otherwise ignored.
	 */
	const openChatOutput = async (
		outputId: string,
		leaveIfElsewhere: boolean,
	) => {
		if (workspaceId === null) return;
		const listed = (items: readonly { id: string }[] | undefined) =>
			items?.some((output) => output.id === outputId) ?? false;
		let found = listed(outputs.data?.items);
		if (!found) {
			const request = ++selectionRequestRef.current;
			const fresh = await queryClient
				.fetchQuery({ ...canvasOutputsQueryOptions(workspaceId), staleTime: 0 })
				.catch(() => null);
			if (!mountedRef.current || selectionRequestRef.current !== request)
				return;
			found = listed(fresh?.items);
		}
		if (found) {
			selectOutput(outputId);
		} else if (leaveIfElsewhere) {
			void navigate({ to: "/outputs/$outputId", params: { outputId } });
		}
	};

	return {
		openedDocsSearch,
		openCanvasDoc,
		selectGadget,
		selectOutput,
		openChatOutput,
	};
}
