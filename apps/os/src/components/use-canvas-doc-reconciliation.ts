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
	persistCanvasPhonePane,
	restoreCanvasPhonePane,
} from "@/lib/canvas-phone-pane";
import {
	reportUnavailableWorkspaceItem,
	WORKSPACE_ITEM_ARCHIVED,
	type WorkspaceArchiveTarget,
} from "@/lib/workspace-item-archive";
import {
	nextCanvasDocAfterClose,
	primaryCanvasDoc,
	fetchGadgetDetail,
	linkedOutputIdFromManifest,
	archiveMatchesDoc,
} from "./canvas-docs";
import type { QueryClient } from "@tanstack/react-query";
import type { useCanvasWorkspaceData } from "./use-canvas-workspace-data";

export function useCanvasDocReconciliation({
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
}: {
	queryClient: QueryClient;
	canvasSearch: CanvasSearch;
	requestedView: CanvasWorkpieceMode | undefined;
	requestedPane: CanvasMobilePane | undefined;
	requestedFocus: true | undefined;
	requestedDoc: CanvasWorkpieceSelection | null;
	requestedDocs: CanvasWorkpieceSelection[];
	selectedDoc: CanvasWorkpieceSelection | null;
	setSelectedDoc: Dispatch<SetStateAction<CanvasWorkpieceSelection | null>>;
	setMissingWorkpiece: Dispatch<
		SetStateAction<{
			workspaceId: string;
			doc: CanvasWorkpieceSelection;
		} | null>
	>;
	setResourceRailOpen: Dispatch<SetStateAction<boolean>>;
	setFocusMode: Dispatch<SetStateAction<boolean>>;
	setMobilePane: Dispatch<SetStateAction<CanvasMobilePane>>;
	setOpenedDocs: Dispatch<SetStateAction<CanvasWorkpieceSelection[]>>;
	closedTabs: ReadonlyMap<string, readonly CanvasWorkpieceSelection[]>;
	setClosedTabs: Dispatch<
		SetStateAction<ReadonlyMap<string, readonly CanvasWorkpieceSelection[]>>
	>;
	narrow: boolean;
	paneRequestKeyRef: RefObject<string | null>;
	cancelPendingClose: () => void;
	openStagePane: () => void;
	noteUnaskedSelection: (key: string) => void;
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
	appNavigationPending: boolean;
	gadgets: ReturnType<typeof useCanvasWorkspaceData>["gadgets"];
	outputs: ReturnType<typeof useCanvasWorkspaceData>["outputs"];
	tabDetailsPending: boolean;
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
		const gone = new Map<string, WorkspaceArchiveTarget>();
		const known = knownWorkpieces.current;
		for (const doc of [
			...openedDocsRef.current,
			...(closedTabs.get(workspaceId) ?? []),
			...(requestedDoc ? [requestedDoc] : []),
		]) {
			if (doc.type === "repository") continue;
			const key = canvasDocKey(doc);
			const previous = known.get(key);
			const outputId =
				doc.type === "output"
					? doc.id
					: ([...linkedOutputEditors].find(
							([, editorId]) => editorId === doc.id,
						)?.[0] ?? previous?.outputId);
			const output = outputs.data?.items.find((item) => item.id === outputId);
			const gadget =
				doc.type === "gadget"
					? gadgets.data?.items.find((item) => item.id === doc.id)
					: undefined;
			const outputGone =
				outputId !== undefined &&
				(output?.status === "archived" ||
					(!output && outputs.data && !outputs.data.truncated));
			const gadgetGone =
				gadget?.status === "archived" ||
				(doc.type === "gadget" &&
					!gadget &&
					gadgets.data &&
					!gadgets.data.truncated);
			if (previous && (outputGone || gadgetGone)) {
				gone.set(previous.outputId ?? previous.gadgetId, previous);
			} else if (
				output?.status === "active" &&
				(doc.type === "output" || gadget)
			) {
				known.set(key, {
					workspaceId,
					title: output.title,
					outputId: output.id,
					gadgetId: linkedOutputEditors.get(output.id) ?? previous?.gadgetId,
				});
			} else if (gadget && !previous?.outputId) {
				known.set(key, {
					workspaceId,
					title: gadget.name,
					gadgetId: gadget.id,
				});
			}
		}
		const unavailable = [...gone.values()];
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
	// changes and removes stale/deleted resource ids once their bounded list has
	// resolved.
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
		const toEditor = (
			doc: CanvasWorkpieceSelection,
		): CanvasWorkpieceSelection => {
			const gadgetId =
				doc.type === "output" ? outputEditors.get(doc.id) : undefined;
			return gadgetId ? { type: "gadget", id: gadgetId } : doc;
		};
		if (
			requestedDoc.type === "output" ||
			requestedDocs.some((doc) => doc.type === "output")
		) {
			// An output link names the file; its gadget is where it opens.
			if (!outputEditorsReady) return;
			const selected = toEditor(requestedDoc);
			if (
				canvasDocKey(selected) !== canvasDocKey(requestedDoc) ||
				requestedDocs.some(
					(doc) => canvasDocKey(toEditor(doc)) !== canvasDocKey(doc),
				)
			) {
				writeCanvasSearch(
					{
						...canvasSearch,
						workpiece: canvasDocKey(selected),
						workpieces: canvasDocsSearchValue(requestedDocs.map(toEditor)),
					},
					true,
				);
				return;
			}
		}

		const candidates =
			requestedDoc.type === "gadget"
				? gadgets.data?.items
				: outputs.data?.items;
		if (requestedDoc.type !== "repository" && !candidates) return;
		if (
			requestedDoc.type !== "repository" &&
			!candidates?.some(
				(candidate) =>
					candidate.id === requestedDoc.id && candidate.status !== "archived",
			)
		) {
			// Drop the unresolvable param so the URL stays canonical and no
			// downstream query is issued for it, but land on the workbench and
			// keep the request itself so the stage can explain what was missing
			// instead of impersonating an untouched workspace.
			const pane = requestedPane === "resources" ? "resources" : "workpiece";
			if (workspaceId) setMissingWorkpiece({ workspaceId, doc: requestedDoc });
			setSelectedDoc(null);
			updateOpenedDocs(() => []);
			setWorkpieceMode("workpiece");
			setFocusMode(false);
			setMobilePane(pane);
			setResourceRailOpen(pane === "resources");
			writeCanvasSearch({ pane }, true);
			return;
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

		if (paneRequestKeyRef.current !== canvasDocKey(resolvedDoc)) {
			paneRequestKeyRef.current = canvasDocKey(resolvedDoc);
			openStagePane();
		}
		setMissingWorkpiece(null);
		setSelectedDoc(resolvedDoc);
		/*
		 * Replay the URL's whole tab set, not only the selection. Per-element
		 * validation lets one stale id drop out without discarding the other
		 * tabs in a shared link. User-opened tabs that are
		 * not in the URL survive after it.
		 */
		const urlDocs = requestedDocs.filter((doc) => {
			if (doc.type === "repository") return true;
			const list =
				doc.type === "gadget" ? gadgets.data?.items : outputs.data?.items;
			return (
				!list ||
				list.some(
					(candidate) =>
						candidate.id === doc.id && candidate.status !== "archived",
				)
			);
		});
		updateOpenedDocs((current) => {
			const next: CanvasWorkpieceSelection[] = [];
			const push = (doc: CanvasWorkpieceSelection) => {
				if (
					!next.some(
						(candidate) => canvasDocKey(candidate) === canvasDocKey(doc),
					)
				) {
					next.push(doc);
				}
			};
			for (const doc of urlDocs) {
				push(
					current.find(
						(candidate) => canvasDocKey(candidate) === canvasDocKey(doc),
					) ?? doc,
				);
			}
			push(resolvedDoc);
			for (const doc of current) push(toEditor(doc));
			return next.length === current.length &&
				next.every(
					(doc, at) => canvasDocKey(doc) === canvasDocKey(current[at]!),
				)
				? current
				: next;
		});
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
		openStagePane,
		outputEditors,
		outputEditorsReady,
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

	// A phone shows one tab at a time, so it remembers which one per workspace:
	// every tab the URL names is saved, and a bare workspace URL reopens it.
	useEffect(() => {
		if (!narrow || workspaceId === null) return;
		if (requestedPane !== undefined) {
			persistCanvasPhonePane(window.localStorage, workspaceId, requestedPane);
			return;
		}
		if (requestedDoc) return;
		// Chat is where a bare URL already lands once nothing opens by itself
		// (see the next effect), so only Files needs writing.
		if (restoreCanvasPhonePane(window.localStorage, workspaceId) !== "files") {
			return;
		}
		setMobilePane("files");
		setResourceRailOpen(false);
		writeCanvasSearch({ pane: "files" }, true);
	}, [narrow, requestedDoc, requestedPane, workspaceId, writeCanvasSearch]);

	// A bare Workspace URL is a first-open request, not an instruction to leave
	// a populated project blank. This deliberately follows the URL reconciliation
	// effect above so its local selection is not cleared in the same commit.
	// Keep every explicit URL pane intact, but once both bounded lists resolve,
	// open the app marked as the workspace default; without one the chat keeps
	// the room. The ref prevents reopening an item a user deliberately closed.
	useEffect(() => {
		if (
			requestedDoc ||
			requestedPane !== undefined ||
			workspaceId === null ||
			!gadgets.data ||
			!outputs.data ||
			appNavigationPending ||
			primaryWorkpieceWorkspaceRef.current === workspaceId
		) {
			return;
		}
		// A phone that last had Chat or Files open goes back there (the effect
		// above this one writes it to the URL) instead of opening an item.
		if (narrow) {
			const remembered = restoreCanvasPhonePane(
				window.localStorage,
				workspaceId,
			);
			if (remembered === "chat" || remembered === "files") return;
		}
		// An empty workspace keeps its chat-first layout until something arrives.
		if (!gadgets.data.items.length && !outputs.data.items.length) return;
		const primary = primaryCanvasDoc(gadgets.data.items, preferredAppId);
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
		const outputItems = outputs.data.items;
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
		appNavigationPending,
		preferredAppId,
		gadgets.data,
		narrow,
		noteUnaskedSelection,
		outputEditors,
		outputs.data,
		queryClient,
		requestedDoc,
		requestedPane,
		updateOpenedDocs,
		workspaceId,
		writeCanvasSearch,
	]);

	return { removeUnavailableDocs };
}
