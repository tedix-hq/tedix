import type { CollabSelection } from "@/collab/presence";
import type { CollabDocCanonical } from "./collab-doc-types";

export function canonicalFiles(
	value: CollabDocCanonical,
	path: string,
): [string, string][] {
	return value.files ? Object.entries(value.files) : [[path, value.text]];
}

export function collabSocketUrl(
	location: { protocol: string; host: string },
	scopeId: string,
	docKey: string,
	scope: "workspace" | "work" = "workspace",
): string {
	const scheme = location.protocol === "https:" ? "wss:" : "ws:";
	return `${scheme}//${location.host}/collab/${scope === "work" ? "work/" : ""}${encodeURIComponent(
		scopeId,
	)}/${encodeURIComponent(docKey)}`;
}

export function selectionOf(state: unknown): CollabSelection | null {
	if (typeof state !== "object" || state === null) return null;
	const selection = (state as { selection?: unknown }).selection;
	if (typeof selection !== "object" || selection === null) return null;
	const candidate = selection as Partial<CollabSelection>;
	return typeof candidate.path === "string" &&
		typeof candidate.anchor === "number" &&
		typeof candidate.head === "number"
		? {
				path: candidate.path,
				anchor: candidate.anchor,
				head: candidate.head,
				...(candidate.space === "rich-text" ? { space: "rich-text" } : {}),
			}
		: null;
}
