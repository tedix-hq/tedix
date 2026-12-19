import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import {
	canvasDocKey,
	type CanvasWorkpieceSelection,
} from "@/lib/canvas-search";

export function resolveCanvasDocEditor(
	doc: CanvasWorkpieceSelection,
	outputs: readonly Pick<OsOutput, "id" | "status">[] | undefined,
	outputEditors: ReadonlyMap<string, string>,
): CanvasWorkpieceSelection {
	const gadgetId =
		doc.type === "output" &&
		outputs?.some((item) => item.id === doc.id && item.status === "active")
			? outputEditors.get(doc.id)
			: undefined;
	return gadgetId ? { type: "gadget", id: gadgetId } : doc;
}

/** Drop unavailable shared tabs without discarding locally opened tabs. */
export function reconcileCanvasDocTabs(
	current: CanvasWorkpieceSelection[],
	urlDocs: readonly CanvasWorkpieceSelection[],
	selectedDoc: CanvasWorkpieceSelection,
	unavailableUrlKeys: ReadonlySet<string>,
	toEditor: (doc: CanvasWorkpieceSelection) => CanvasWorkpieceSelection,
): CanvasWorkpieceSelection[] {
	const next: CanvasWorkpieceSelection[] = [];
	const push = (doc: CanvasWorkpieceSelection) => {
		if (
			!next.some((candidate) => canvasDocKey(candidate) === canvasDocKey(doc))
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
	push(selectedDoc);
	for (const doc of current) {
		if (!unavailableUrlKeys.has(canvasDocKey(doc))) push(toEditor(doc));
	}
	return next.length === current.length &&
		next.every((doc, at) => canvasDocKey(doc) === canvasDocKey(current[at]!))
		? current
		: next;
}
