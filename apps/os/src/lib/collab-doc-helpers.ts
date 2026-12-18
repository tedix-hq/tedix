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
