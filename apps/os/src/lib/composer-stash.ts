import type { WorkspaceChatComposerFile } from "@/components/workspace-chat-upload-hooks";
import { chatStashKey } from "./chat-draft-storage";

/** A draft set aside: its text and the files already uploaded with it. */
export interface StashedDraft {
	id: string;
	text: string;
	files: Pick<
		WorkspaceChatComposerFile,
		"outputId" | "title" | "mimeType" | "chatOnly"
	>[];
}

export const STASH_LIMIT = 100;

/** Newest first. Empty when storage is unavailable or unreadable. */
export function readStash(workspaceId: string): StashedDraft[] {
	try {
		const stored = JSON.parse(
			localStorage.getItem(chatStashKey(workspaceId)) ?? "[]",
		) as StashedDraft[];
		return Array.isArray(stored) ? stored : [];
	} catch {
		return [];
	}
}

/** False when the browser would not keep it; the draft then stays in the box. */
export function writeStash(
	workspaceId: string,
	entries: StashedDraft[],
): boolean {
	try {
		const key = chatStashKey(workspaceId);
		if (entries.length) localStorage.setItem(key, JSON.stringify(entries));
		else localStorage.removeItem(key);
		return true;
	} catch {
		return false;
	}
}
