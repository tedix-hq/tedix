/**
 * Which of the agent's file writes apply at once. Creating or editing one
 * doc, sheet or deck in this workspace needs no decision: version history
 * and undo are the way back. Removing content, deleting, sharing, filing
 * Work and anything outside the workspace's own files waits for a person.
 */
import { removesContent } from "./approval-modes";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	isIrreversibleFileAction,
	isWorkspaceFileAction,
} from "./file-actions";

/** The exact binding methods that apply at once. */
const FILE_WRITES: Record<string, readonly string[]> = {
	outputs: ["create", "revise"],
	documents: ["replace", "edit"],
	sheets: ["replace", "edit", "filter", "convert"],
	presentations: ["replace", "edit"],
};

/** Bindings whose edits keep version history, so a removal can be undone. */
const VERSIONED_EDITS: Record<string, readonly string[]> = {
	outputs: ["revise"],
	documents: ["replace", "edit"],
	sheets: ["replace", "edit"],
	presentations: ["replace", "edit"],
};

/**
 * In Auto mode, an edit that removes blocks, cells or slides applies at once
 * when it targets an output this conversation's tedi created itself. Older or
 * shared outputs, deleting a whole output and anything destructive still ask.
 */
export function ownOutputEditAppliesAtOnce(
	binding: string,
	method: string,
	args: unknown[],
	createdHere: (outputId: string) => boolean,
	options: { destructive?: boolean } = {},
): boolean {
	if (options.destructive) return false;
	if (!VERSIONED_EDITS[binding]?.includes(method)) return false;
	const outputId = (args[0] as { outputId?: unknown } | null | undefined)
		?.outputId;
	return typeof outputId === "string" && createdHere(outputId);
}

export function fileWriteAppliesAtOnce(
	binding: string,
	method: string,
	args: unknown[],
	/** `destructive`: anything beyond a bounded write to one file. */
	options: { destructive?: boolean } = {},
): boolean {
	if (options.destructive || isIrreversibleFileAction(binding, method))
		return false;
	if (
		binding === "outputs" &&
		method === "archive" &&
		isRecord(args[0]) &&
		args[0].folder !== undefined
	)
		return false;
	if (removesContent(args)) return false;
	return (
		isWorkspaceFileAction(binding, method) ||
		(FILE_WRITES[binding]?.includes(method) ?? false)
	);
}
