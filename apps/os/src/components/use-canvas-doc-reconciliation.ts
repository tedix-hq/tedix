import {
	useEffect,
	useEffectEvent,
	useRef,
	type SetStateAction,
	type Dispatch,
	type RefObject,
} from "react";
import {
	canvasDocsSearchValue,
	canvasDocKey,
	canvasModeIsValidForDoc,
	type CanvasWorkpieceSelection,
	type CanvasSearch,
	type CanvasWorkpieceMode,
	type CanvasMobilePane,
} from "@/lib/canvas-search";
import {
	reportUnavailableWorkspaceItem,
	WORKSPACE_ITEM_ARCHIVED,
	type WorkspaceArchiveTarget,
} from "@/lib/workspace-item-archive";
import {
	canvasDocIsUnavailable,
	reconcileKnownCanvasDocs,
} from "./canvas-doc-availability";
import {
	reconcileCanvasDocTabs,
	resolveCanvasDocEditor,
} from "./canvas-doc-tabs";
import { archiveMatchesDoc, nextCanvasDocAfterClose } from "./canvas-docs";
import { READ_ONLY_OUTPUT_VIEW } from "@/lib/output-navigation";
import type { QueryClient } from "@tanstack/react-query";
import type { UseNavigateResult } from "@tanstack/react-router";
import type { MissingWorkpiece } from "./use-canvas-stage-state";
import type { useCanvasWorkspaceData } from "./use-canvas-workspace-data";
import { useCanvasWorkspaceEntry } from "./use-canvas-workspace-entry";

export function useCanvasDocReconciliation({
	queryClient,
	navigate,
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
	outputLinks,
	linkedOutputEditors,
	outputEditors,
	outputEditorsReady,
}: {
	queryClient: QueryClient;
	navigate: UseNavigateResult<"/workspace/$workspaceId">;
	canvasSearch: CanvasSearch;
	requestedView: CanvasWorkpieceMode | undefined;
	requestedPane: CanvasMobilePane | undefined;
	requestedFocus: true | undefined;
	requestedDoc: CanvasWorkpieceSelection | null;
	requestedDocs: CanvasWorkpieceSelection[];
	selectedDoc: CanvasWorkpieceSelection | null;
	setSelectedDoc: Dispatch<SetStateAction<CanvasWorkpieceSelection | null>>;
	setMissingWorkpiece: Dispatch<SetStateAction<MissingWorkpiece | null>>;
	setResourceRailOpen: Dispatch<SetStateAction<boolean>>;
	setFocusMode: Dispatch<SetStateAction<boolean>>;
	setMobilePane: Dispatch<SetStateAction<CanvasMobilePane>>;
	setOpenedDocs: Dispatch<SetStateAction<CanvasWorkpieceSelection[]>>;
	closedTabs: ReadonlyMap<string, readonly CanvasWorkpieceSelection[]>;
	setClosedTabs: Dispatch<
		SetStateAction<ReadonlyMap<string, readonly CanvasWorkpieceSelection[]>>
	>;
	narrow: boolean;
	paneAskedRef: RefObject<boolean>;
	paneRequestKeyRef: RefObject<string | null>;
	cancelPendingClose: () => void;
	openStagePane: () => void;
	noteUnaskedSelection: (key: string) => "workpiece" | undefined;
	setWorkpieceMode: Dispatch<SetStateAction<CanvasWorkpieceMode>>;
	selectionRequestRef: RefObject<number>;
	mountedRef: RefObject<boolean>;
	primaryWorkpieceWorkspaceRef: RefObject<string | null>;
	openedDocsRef: RefObject<CanvasWorkpieceSelection[]>;
	writeCanvasSearch: (next: CanvasSearch, replace?: boolean) => void;
	updateOpenedDocs: (
		update: (current: CanvasWorkpieceSelection[]) => CanvasWorkpieceSelection[],
	) => void;
	workspaceId: string | null;
	canAuthorWorkspace: boolean;
	preferredAppId: string | undefined;
	gadgets: ReturnType<typeof useCanvasWorkspaceData>["gadgets"];
	outputs: ReturnType<typeof useCanvasWorkspaceData>["outputs"];
	tabDetailsPending: boolean;
	outputLinks: ReturnType<typeof useCanvasWorkspaceData>["outputLinks"];
	linkedOutputEditors: Map<string, string>;
	outputEditors: Map<string, string>;
	outputEditorsReady: boolean;
}) {
	// Remember the file/editor pairing before either live list removes it.
	const knownWorkpieces = useRef(new Map<string, WorkspaceArchiveTarget>());
	const knownWorkspace = useRef(workspaceId);
	const searchBeingReplaced = useRef<CanvasSearch | null>(null);
	const removeUnavailableDocs = (
		matches: (doc: CanvasWorkpieceSelection) => boolean,
	) => {
		if (workspaceId) {
			setClosedTabs((history) => {
				const tabs = history.get(workspaceId);
				const remaining = tabs?.filter((doc) => !matches(doc));
				return tabs && remaining && remaining.length !== tabs.length
					? new Map(history).set(workspaceId, remaining)
					: history;
			});
		}
		const current = openedDocsRef.current;
		const remaining = current.filter((doc) => !matches(doc));
		const requestedGone = requestedDoc !== null && matches(requestedDoc);
		if (!requestedGone && remaining.length === current.length) return false;
		openedDocsRef.current = remaining;
		setOpenedDocs(remaining);
		const selectedGone = selectedDoc !== null && matches(selectedDoc);
		if (!requestedGone && !selectedGone) {
			writeCanvasSearch(
				{ ...canvasSearch, workpieces: canvasDocsSearchValue(remaining) },
				true,
			);
			return true;
		}
		searchBeingReplaced.current = canvasSearch;
		const closing = new Set(current.filter(matches).map(canvasDocKey));
		if (requestedGone) closing.add(canvasDocKey(requestedDoc));
		const previous = selectedDoc ?? requestedDoc;
		const next = nextCanvasDocAfterClose(
			current,
			closing,
			previous ? canvasDocKey(previous) : null,
		);
		selectionRequestRef.current += 1;
		cancelPendingClose();
		setSelectedDoc(next);
		setMissingWorkpiece(null);
		setWorkpieceMode("workpiece");
		setFocusMode(false);
		setResourceRailOpen(false);
		setMobilePane(next ? "workpiece" : "chat");
		if (!next) primaryWorkpieceWorkspaceRef.current = workspaceId;
		writeCanvasSearch(
			next
				? {
						workpiece: canvasDocKey(next),
						workpieces: canvasDocsSearchValue(remaining),
						pane: "workpiece",
					}
				: { pane: "chat" },
			true,
		);
		return true;
	};
	const onLocalArchive = useEffectEvent((items: WorkspaceArchiveTarget[]) => {
		const archived = items
			.filter((item) => item.workspaceId === workspaceId)
			.map((item) => ({
				...item,
				gadgetId:
					item.gadgetId ??
					(item.outputId ? linkedOutputEditors.get(item.outputId) : undefined),
			}));
		removeUnavailableDocs((doc) =>
			archived.some(
				(item) =>
					archiveMatchesDoc(item, doc) ||
					(doc.type === "gadget" &&
						item.outputId !== undefined &&
						knownWorkpieces.current.get(canvasDocKey(doc))?.outputId ===
							item.outputId),
			),
		);
	});
	useEffect(() => {
		const handleArchive = (event: Event) =>
			onLocalArchive((event as CustomEvent<WorkspaceArchiveTarget[]>).detail);
		window.addEventListener(WORKSPACE_ITEM_ARCHIVED, handleArchive);
		return () =>
			window.removeEventListener(WORKSPACE_ITEM_ARCHIVED, handleArchive);
	}, []);

	const reconcileUnavailableDocs = useEffectEvent(() => {
		if (knownWorkspace.current !== workspaceId) {
			knownWorkspace.current = workspaceId;
			knownWorkpieces.current.clear();
		}
		if (!workspaceId) return false;
		const unavailable = reconcileKnownCanvasDocs({
			docs: [
				...openedDocsRef.current,
				...(closedTabs.get(workspaceId) ?? []),
				...(requestedDoc ? [requestedDoc] : []),
			],
			gadgets: gadgets.data,
			outputs: outputs.data,
			known: knownWorkpieces.current,
			linkedOutputEditors,
			workspaceId,
		});
		if (
			!unavailable.length ||
			!removeUnavailableDocs((doc) =>
				unavailable.some((item) => archiveMatchesDoc(item, doc)),
			)
		)
			return false;
		for (const item of unavailable)
			void reportUnavailableWorkspaceItem(
				queryClient,
				item,
				canAuthorWorkspace,
			);
		return true;
	});

	// URL search is the durable selection contract. Local state mirrors it so a
	// click feels immediate, while this effect replays refresh and history
	// changes and removes resource ids once they are known to be unavailable.
	useEffect(() => {
		if (
			knownWorkspace.current === workspaceId &&
			searchBeingReplaced.current === canvasSearch
		)
			return;
		searchBeingReplaced.current = null;
		if (reconcileUnavailableDocs()) return;
		if (!requestedDoc) {
			const pane = requestedPane ?? "chat";
			paneRequestKeyRef.current = null;
			paneAskedRef.current = false;
			setSelectedDoc(null);
			setWorkpieceMode("workpiece");
			setFocusMode(false);
			setMobilePane(pane);
			setResourceRailOpen(pane === "resources");
			if (requestedView || requestedFocus) {
				writeCanvasSearch(
					{
						pane: requestedPane,
					},
					true,
				);
			}
			return;
		}

		if (tabDetailsPending) return;
		const outputLink =
			requestedDoc.type === "output" ? outputLinks[requestedDoc.id] : undefined;
		if (outputLink === "archived") {
			searchBeingReplaced.current = canvasSearch;
			void navigate({
				to: "/outputs/$outputId",
				params: { outputId: requestedDoc.id },
				search: {
					view: READ_ONLY_OUTPUT_VIEW,
					passage: canvasSearch.passage,
					page: canvasSearch.page,
				},
				replace: true,
			});
			return;
		}
		const lists = { gadgets: gadgets.data, outputs: outputs.data };
		const isUnavailable = (doc: CanvasWorkpieceSelection) =>
			canvasDocIsUnavailable(doc, lists, outputLinks);
		const candidates =
			requestedDoc.type === "gadget" ? gadgets.data : outputs.data;
		if (requestedDoc.type !== "repository" && !candidates) return;
		if (isUnavailable(requestedDoc)) {
			// Keep the request so the stage can explain why the link did not open.
			const pane = requestedPane === "resources" ? "resources" : "workpiece";
			if (workspaceId)
				setMissingWorkpiece({
					workspaceId,
					doc: requestedDoc,
					reason: outputLink,
				});
			setSelectedDoc(null);
			updateOpenedDocs(() => []);
			setWorkpieceMode("workpiece");
			setFocusMode(false);
			setMobilePane(pane);
			setResourceRailOpen(pane === "resources");
			writeCanvasSearch({ pane }, true);
			return;
		}

		const toEditor = (doc: CanvasWorkpieceSelection) =>
			resolveCanvasDocEditor(doc, outputs.data?.items, outputEditors);
		const urlDocs = requestedDocs.filter((doc) => !isUnavailable(doc));
		if (
			requestedDoc.type === "output" ||
			urlDocs.some((doc) => doc.type === "output")
		) {
			// An output link names the file; its gadget is where it opens.
			if (!outputEditorsReady) return;
			const selected = toEditor(requestedDoc);
			if (
				canvasDocKey(selected) !== canvasDocKey(requestedDoc) ||
				urlDocs.some((doc) => canvasDocKey(toEditor(doc)) !== canvasDocKey(doc))
			) {
				writeCanvasSearch(
					{
						...canvasSearch,
						workpiece: canvasDocKey(selected),
						workpieces: canvasDocsSearchValue(urlDocs.map(toEditor)),
					},
					true,
				);
				return;
			}
		}

		const resolvedDoc =
			openedDocsRef.current.find(
				(candidate) => canvasDocKey(candidate) === canvasDocKey(requestedDoc),
			) ?? requestedDoc;
		const requestedMode = requestedView ?? "workpiece";
		const mode = canvasModeIsValidForDoc(requestedMode, resolvedDoc)
			? requestedMode
			: "workpiece";
		const pane = requestedFocus ? "workpiece" : (requestedPane ?? "workpiece");

		const asked = requestedPane === "workpiece";
		if (
			paneRequestKeyRef.current !== canvasDocKey(resolvedDoc) ||
			(asked && !paneAskedRef.current)
		) {
			paneRequestKeyRef.current = canvasDocKey(resolvedDoc);
			openStagePane();
		}
		paneAskedRef.current = asked;
		setMissingWorkpiece(null);
		setSelectedDoc(resolvedDoc);
		const unavailableUrlKeys = new Set(
			requestedDocs.filter(isUnavailable).map(canvasDocKey),
		);
		updateOpenedDocs((current) =>
			reconcileCanvasDocTabs(
				current,
				urlDocs,
				resolvedDoc,
				unavailableUrlKeys,
				toEditor,
			),
		);
		setWorkpieceMode(mode);
		setFocusMode(requestedFocus === true);
		setMobilePane(pane);
		setResourceRailOpen(pane === "resources" && !requestedFocus);

		if (mode !== requestedMode || (requestedFocus && requestedPane !== pane)) {
			writeCanvasSearch(
				{
					...canvasSearch,
					view: mode === "workpiece" ? undefined : mode,
					pane,
				},
				true,
			);
		}
	}, [
		canvasSearch,
		gadgets.data,
		linkedOutputEditors,
		navigate,
		openStagePane,
		outputEditors,
		outputEditorsReady,
		outputLinks,
		outputs.data,
		requestedDoc,
		requestedDocs,
		requestedFocus,
		requestedPane,
		requestedView,
		tabDetailsPending,
		updateOpenedDocs,
		workspaceId,
		writeCanvasSearch,
	]);

	// Open the workspace default after URL reconciliation so its selection
	// is not cleared in the same commit.
	useCanvasWorkspaceEntry({
		gadgets: gadgets.data,
		mountedRef,
		narrow,
		noteUnaskedSelection,
		outputEditors,
		outputs: outputs.data,
		preferredAppId,
		primaryWorkpieceWorkspaceRef,
		queryClient,
		requestedConversation: canvasSearch.conversation,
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
	});

	return { removeUnavailableDocs };
}
