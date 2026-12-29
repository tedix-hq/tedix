import { useState } from "react";
import { getChatDraftItem, setChatDraftItem } from "./chat-draft-storage";

function readText(key: string) {
	try {
		return getChatDraftItem(key) ?? "";
	} catch {
		// Without storage the text lives on this page only.
		return "";
	}
}

/** Unsent text that is still there after leaving the page and coming back. */
export function useKeptText(key: string) {
	const [kept, setKept] = useState(() => ({ key, text: readText(key) }));
	const text = kept.key === key ? kept.text : readText(key);
	const setText = (next: string) => {
		setKept({ key, text: next });
		try {
			setChatDraftItem(key, next);
		} catch {
			// Without storage the text lives on this page only.
		}
	};
	return [text, setText] as const;
}
