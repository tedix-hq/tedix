import {
	useEffect,
	useMemo,
	useRef,
	useState,
	type SetStateAction,
	type Dispatch,
	type RefObject,
} from "react";
import {
	CanvasWorkpieceViewMenu,
	canvasWorkpieceModeOptions,
} from "@/components/canvas-workpiece-view-menu";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { toast } from "@/components/kumo/toast";
import {
	canvasDocsSearchValue,
	canvasDocKey,
	type CanvasWorkpieceSelection,
	type CanvasSearch,
	type CanvasWorkpieceMode,
} from "@/lib/canvas-search";
import { isDesktopTry } from "@/lib/local-inference";
import { errorMessage } from "@/lib/orpc-error";
import { outputDetailQueryOptions } from "@/lib/query-options/workspaces";
import {
	attachOutputEditor,
	outputEditorKind,
} from "@/lib/output-editor-attach";
import type { QueryClient } from "@tanstack/react-query";
import type { useCanvasWorkspaceData } from "./use-canvas-workspace-data";

const ATTACH_FAILURE_NOTICE_MS = 15_000;

export function useCanvasWorkpieceEditor({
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
}: {
	queryClient: QueryClient;
	canvasSearch: CanvasSearch;
	selectedDoc: CanvasWorkpieceSelection | null;
	setSelectedDoc: Dispatch<SetStateAction<CanvasWorkpieceSelection | null>>;
	openedDocs: CanvasWorkpieceSelection[];
	phone: boolean;
	workpieceMode: CanvasWorkpieceMode;
	mountedRef: RefObject<boolean>;
	openedDocsRef: RefObject<CanvasWorkpieceSelection[]>;
	writeCanvasSearch: (next: CanvasSearch, replace?: boolean) => void;
	updateOpenedDocs: (
		update: (current: CanvasWorkpieceSelection[]) => CanvasWorkpieceSelection[],
	) => void;
	workspaceId: string | null;
	operationalContext: ReturnType<
		typeof useCanvasWorkspaceData
	>["operationalContext"];
	canAttachEditor: boolean;
	outputs: ReturnType<typeof useCanvasWorkspaceData>["outputs"];
	mediaFiles: Map<string, "audio" | "video" | "image" | "pdf">;
	outputEditors: Map<string, string>;
	outputEditorsReady: boolean;
	selectedHasOperations: boolean;
	selectedIsTasksApp: boolean;
	selectedDraftCount: number;
	selectedAppDataVisible: boolean;
	selectedMediaKind: "audio" | "video" | "image" | "pdf" | undefined;
	selectedOutputKind:
		| "video"
		| "document"
		| "presentation"
		| "sheet"
		| null
		| undefined;
	selectWorkpieceMode: (mode: CanvasWorkpieceMode) => void;
}) {
	const [readOnlyOutputs, setReadOnlyOutputs] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const attachingOutputsRef = useRef(new Set<string>());
	const canvasSearchRef = useRef(canvasSearch);
	canvasSearchRef.current = canvasSearch;
	/*
	 * A file with no editor app yet opens straight in its editor for someone
	 * who may attach one: the editor is attached first and takes the file's
	 * tab. Everyone else, and a file whose editor could not be attached, gets
	 * the read-only view.
	 */
	const opensInEditor =
		selectedDoc?.type === "output" &&
		outputs.data?.items.some(
			(item) => item.id === selectedDoc.id && item.status === "active",
		) === true &&
		!readOnlyOutputs.has(selectedDoc.id) &&
		!mediaFiles.has(selectedDoc.id) &&
		(operationalContext.isPending || canAttachEditor);
	const attachOutputId =
		opensInEditor &&
		canAttachEditor &&
		outputEditorsReady &&
		!outputEditors.has(selectedDoc.id)
			? selectedDoc.id
			: null;
	useEffect(() => {
		const attaching = attachingOutputsRef.current;
		if (!workspaceId || !attachOutputId || attaching.has(attachOutputId))
			return;
		const outputId = attachOutputId;
		attaching.add(outputId);
		void (async () => {
			const kind = outputEditorKind(
				await queryClient.fetchQuery(outputDetailQueryOptions(outputId)),
			);
			// An upload such as a Word file is only ever shown, so nothing failed.
			if (!kind) {
				setReadOnlyOutputs((current) => new Set(current).add(outputId));
				return;
			}
			const gadgetId = await attachOutputEditor(
				queryClient,
				workspaceId,
				outputId,
				kind,
			);
			const outputKey = canvasDocKey({ type: "output", id: outputId });
			const editor: CanvasWorkpieceSelection = { type: "gadget", id: gadgetId };
			const tabs = openedDocsRef.current
				.map((doc) => (canvasDocKey(doc) === outputKey ? editor : doc))
				.filter(
					(doc, at, all) =>
						all.findIndex(
							(other) => canvasDocKey(other) === canvasDocKey(doc),
						) === at,
				);
			// The person closed the file or left while its editor was attached.
			if (
				!mountedRef.current ||
				!tabs.some((doc) => canvasDocKey(doc) === canvasDocKey(editor))
			)
				return;
			updateOpenedDocs(() => tabs);
			setSelectedDoc((current) =>
				current && canvasDocKey(current) === outputKey ? editor : current,
			);
			// Read the search as it is now: the person may have switched tabs
			// or changed parameters while the editor attached.
			const latestSearch = canvasSearchRef.current;
			if (latestSearch.workpiece === outputKey)
				writeCanvasSearch(
					{
						...latestSearch,
						workpiece: canvasDocKey(editor),
						workpieces: canvasDocsSearchValue(tabs),
					},
					true,
				);
		})()
			.catch((error: unknown) => {
				setReadOnlyOutputs((current) => new Set(current).add(outputId));
				if (!mountedRef.current) return;
				const toastId = `attach-editor-${outputId}`;
				toast.warning("This file opened read-only", {
					id: toastId,
					description: errorMessage(error, "Its editor could not be attached."),
					duration: ATTACH_FAILURE_NOTICE_MS,
					actions: [
						{
							children: "Try again",
							onClick: () => {
								toast.dismiss(toastId);
								setReadOnlyOutputs((current) => {
									const next = new Set(current);
									next.delete(outputId);
									return next;
								});
							},
						},
					],
				});
			})
			.finally(() => {
				attaching.delete(outputId);
			});
		// One attach per file: later renders must not restart it.
	}, [attachOutputId, workspaceId]);

	/* The file a selected app edits, when it is a Doc, Sheet or Slides editor. */
	const editedOutputIds = useMemo(() => {
		const ids = new Map<string, string>();
		for (const [outputId, gadgetId] of outputEditors) {
			if (!ids.has(gadgetId)) ids.set(gadgetId, outputId);
		}
		return ids;
	}, [outputEditors]);
	const selectedEditedOutputId =
		selectedDoc?.type === "gadget"
			? (editedOutputIds.get(selectedDoc.id) ?? null)
			: null;
	const selectedShareItem = selectedEditedOutputId
		? { type: "output" as const, id: selectedEditedOutputId }
		: selectedDoc && selectedDoc.type !== "repository"
			? {
					type: selectedDoc.type,
					id: selectedDoc.id,
					onOpenReview: () => selectWorkpieceMode("activity"),
				}
			: undefined;
	const selectedFileEditorKind =
		outputs.data?.items.find((output) => output.id === selectedEditedOutputId)
			?.kind ?? null;
	const showSelectedAppData = selectedAppDataVisible && !selectedEditedOutputId;
	/* A file editor has no History; an old link to it shows the editor. A link
	   to Data shows the app to someone who cannot see its data. */
	const shownWorkpieceMode =
		(workpieceMode === "history" && selectedEditedOutputId) ||
		(workpieceMode === "data" && !showSelectedAppData) ||
		(workpieceMode === "operations" && !selectedHasOperations)
			? "workpiece"
			: workpieceMode;
	// Use a stable DOM order even when the user reorders the tab strip:
	// a normal DOM move would reload the editor's iframe.
	const gadgetTabs = openedDocs
		.filter((doc) => doc.type === "gadget")
		.sort((a, b) => a.id.localeCompare(b.id));
	const workpieceViewOptions = selectedDoc
		? canvasWorkpieceModeOptions(
				selectedDoc,
				selectedMediaKind ?? selectedOutputKind,
				selectedDraftCount,
				shownWorkpieceMode,
				selectedFileEditorKind,
				showSelectedAppData,
				selectedHasOperations,
			).filter(
				// Keep a way back to the file from an explicitly opened view.
				({ value }) =>
					!selectedEditedOutputId ||
					value === "workpiece" ||
					value === shownWorkpieceMode,
			)
		: [];
	// A phone has room for one row above the open item, so the view tabs fold
	// into a menu on that row.
	// Someone trying Tedix on their Mac only needs the task form. Opening
	// Connections from the workspace menu brings the other views back.
	const onlyTasks =
		selectedIsTasksApp && shownWorkpieceMode === "workpiece" && isDesktopTry();
	const onlyFile =
		Boolean(selectedEditedOutputId) && shownWorkpieceMode === "workpiece";
	const workpieceViewControls =
		!selectedDoc || onlyTasks || onlyFile ? null : phone ? (
			<CanvasWorkpieceViewMenu
				draftCount={selectedDraftCount}
				onValueChange={selectWorkpieceMode}
				options={workpieceViewOptions}
				value={shownWorkpieceMode}
			/>
		) : (
			<SegmentedControl
				ariaLabel="Active workpiece view"
				className="canvas-workpiece-mode-switcher"
				compact
				onValueChange={selectWorkpieceMode}
				options={workpieceViewOptions}
				value={shownWorkpieceMode}
			/>
		);

	return {
		opensInEditor,
		selectedEditedOutputId,
		selectedShareItem,
		selectedFileEditorKind,
		shownWorkpieceMode,
		editedOutputIds,
		gadgetTabs,
		workpieceViewControls,
	};
}
