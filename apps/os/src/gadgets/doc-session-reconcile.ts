import {
	mergeOutputContent,
	type OutputMergePreference,
} from "@tedix/api-contract/utils/output-merge";
import type { DocumentContent } from "./doc-client-types";
import { blocksFromRichText } from "./doc-engine";
import type { Saved } from "./doc-session";

export function parseSavedDocument(
	value: Saved,
	workspaceId: string,
	loaded: Saved | undefined,
): Saved {
	if (
		value?.output?.workspaceId !== workspaceId ||
		value.output.kind !== "document" ||
		!value.output.id ||
		!Number.isInteger(value.revision?.revision) ||
		value.revision.content?.kind !== "document" ||
		!Array.isArray(value.revision.content.blocks) ||
		(loaded && loaded.output.id !== value.output.id)
	)
		throw new Error("The app returned an invalid document");
	return value;
}

export function hasNewerDocRevision(
	data: unknown,
	slot: string,
	loaded: Saved | undefined,
): boolean {
	const frame = data as {
		jsonrpc?: unknown;
		method?: unknown;
		params?: { outputs?: unknown };
	} | null;
	if (
		frame?.jsonrpc !== "2.0" ||
		frame.method !== "tedix/outputs-changed" ||
		!Array.isArray(frame.params?.outputs) ||
		!loaded
	)
		return false;
	for (const output of frame.params.outputs)
		if (
			output.slot === slot &&
			output.outputId === loaded.output.id &&
			Number.isInteger(output.revision) &&
			output.revision > loaded.revision.revision
		)
			return true;
	return false;
}

/** Keep local edits on overlap or when the base is gone, unless asked to take the saved copy. */
export function reconcileDocContent(
	base: DocumentContent | undefined,
	mine: DocumentContent,
	saved: DocumentContent,
	normalized: (content: DocumentContent) => DocumentContent,
	prefer?: OutputMergePreference,
): DocumentContent {
	if (!base) return prefer === "theirs" ? saved : mine;
	const merged = mergeOutputContent(normalized(base), mine, normalized(saved), {
		prefer: prefer ?? "mine",
		documentBlocks: blocksFromRichText,
	});
	return merged.ok ? (merged.content as DocumentContent) : mine;
}
