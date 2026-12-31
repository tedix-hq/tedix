import { mergeOutputContent } from "@tedix/api-contract/utils/output-merge";
import { mergeDocs } from "@tedix/document-model/steps";
import type { DocumentContent } from "./doc-client-types";
import { blocksFromRichText } from "./doc-engine";
import type { Saved } from "./doc-session";
import { savedText } from "@tedix/document-model/saved";
import type { DocNode } from "./doc-session-content";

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
		!Array.isArray(frame.params?.outputs)
	)
		return false;
	for (const output of frame.params.outputs)
		if (
			output.slot === slot &&
			Number.isInteger(output.revision) &&
			// Before the first read is back, any save of this file may be newer.
			(!loaded ||
				(output.outputId === loaded.output.id &&
					output.revision > loaded.revision.revision))
		)
			return true;
	return false;
}

/**
 * Both people's changes since `base`: the text by the rules of live editing,
 * and this person's choice where both changed a setting such as the typeface.
 * Without `base` this person's copy stays.
 */
export function reconcileDocContent(
	base: DocumentContent | undefined,
	mine: DocumentContent,
	saved: DocumentContent,
	check: (content: DocumentContent) => DocNode,
): DocumentContent {
	if (!base) return mine;
	const text = mergeDocs(check(base), check(mine), check(saved));
	const { richText, suggested } = savedText(text, saved);
	const blocks = blocksFromRichText(richText);
	const settings = (content: DocumentContent) => ({
		...content,
		richText,
		blocks,
		suggested,
	});
	const merged = mergeOutputContent(
		settings(base),
		settings(mine),
		settings(saved),
		{ prefer: "mine", documentBlocks: blocksFromRichText },
	);
	return merged.ok ? (merged.content as DocumentContent) : settings(mine);
}
