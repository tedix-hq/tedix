import type { OsGadget } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import {
	canvasDocKey,
	type CanvasWorkpieceSelection,
} from "@/lib/canvas-search";
import type { WorkspaceArchiveTarget } from "@/lib/workspace-item-archive";
import type { useWorkspaceTabDetails } from "@/lib/use-workspace-tab-details";

type CanvasDocLists = {
	gadgets:
		| {
				items: readonly Pick<OsGadget, "id" | "name" | "status">[];
				truncated: boolean;
		  }
		| undefined;
	outputs:
		| {
				items: readonly Pick<OsOutput, "id" | "title" | "status">[];
				truncated: boolean;
		  }
		| undefined;
};

export function canvasDocIsUnavailable(
	doc: CanvasWorkpieceSelection,
	{ gadgets, outputs }: CanvasDocLists,
	outputLinks: ReturnType<typeof useWorkspaceTabDetails>["outputLinks"],
) {
	if (doc.type === "repository") return false;
	if (doc.type === "output" && outputLinks[doc.id]) return true;
	const list = doc.type === "gadget" ? gadgets : outputs;
	const item = list?.items.find((candidate) => candidate.id === doc.id);
	return item ? item.status === "archived" : list?.truncated === false;
}

/** Remember live file/editor pairings and return known items that are now gone. */
export function reconcileKnownCanvasDocs({
	docs,
	gadgets,
	outputs,
	known,
	linkedOutputEditors,
	workspaceId,
}: CanvasDocLists & {
	docs: readonly CanvasWorkpieceSelection[];
	known: Map<string, WorkspaceArchiveTarget>;
	linkedOutputEditors: ReadonlyMap<string, string>;
	workspaceId: string;
}) {
	const gone = new Map<string, WorkspaceArchiveTarget>();
	for (const doc of docs) {
		if (doc.type === "repository") continue;
		const key = canvasDocKey(doc);
		const previous = known.get(key);
		const outputId =
			doc.type === "output"
				? doc.id
				: ([...linkedOutputEditors].find(
						([, editorId]) => editorId === doc.id,
					)?.[0] ?? previous?.outputId);
		const output = outputs?.items.find((item) => item.id === outputId);
		const gadget =
			doc.type === "gadget"
				? gadgets?.items.find((item) => item.id === doc.id)
				: undefined;
		const outputGone =
			outputId !== undefined &&
			(output?.status === "archived" ||
				(!output && outputs && !outputs.truncated));
		const gadgetGone =
			gadget?.status === "archived" ||
			(doc.type === "gadget" && !gadget && gadgets && !gadgets.truncated);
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
	return [...gone.values()];
}
