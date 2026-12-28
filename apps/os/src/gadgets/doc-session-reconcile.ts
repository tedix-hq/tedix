import { liveNodeKey } from "@tedix/api-contract/utils/live-document-blocks";
import type { LiveNode } from "@tedix/api-contract/utils/live-document-types";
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

/**
 * A line both the screen and a save added is one line. In a shared document
 * the screen may already hold the save's new lines, brought in by another tab,
 * between other lines the save knows nothing of; merging then adds them again.
 */
export function withoutDoubledLines(
	base: DocumentContent | undefined,
	mine: DocumentContent,
	saved: DocumentContent,
	merged: DocumentContent,
): DocumentContent {
	const nodes = (content: DocumentContent) =>
		(content.richText?.content ?? []) as LiveNode[];
	const count = (content: DocumentContent) => {
		const counts = new Map<string, number>();
		for (const node of nodes(content)) {
			const key = liveNodeKey(node);
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		return counts;
	};
	if (!base) return merged;
	const [before, shown, stored, result] = [base, mine, saved, merged].map(
		count,
	);
	// Copies beyond what either side holds, or what both hold once.
	const extra = new Map<string, number>();
	for (const [key, copies] of result!) {
		const had = before!.get(key) ?? 0;
		const most = Math.max(had, shown!.get(key) ?? 0, stored!.get(key) ?? 0);
		if (copies > most) extra.set(key, copies - most);
	}
	if (extra.size === 0) return merged;
	const content = [...nodes(merged)];
	for (let index = content.length - 1; index >= 0; index--) {
		const key = liveNodeKey(content[index]);
		const left = extra.get(key);
		if (!left) continue;
		content.splice(index, 1);
		extra.set(key, left - 1);
	}
	const richText = {
		...merged.richText!,
		content,
	} as DocumentContent["richText"];
	return { ...merged, richText, blocks: blocksFromRichText(richText!) };
}
