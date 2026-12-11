import type { SessionMessage } from "agents/sessions";

/** Text parts are complete blocks, not token deltas. Keep their boundaries. */
export function assistantMessageText(parts: SessionMessage["parts"]): string {
	let text = "";
	for (const part of parts) {
		if (part.type !== "text" || !part.text?.trim()) continue;
		if (text && !/\s$/.test(text) && !/^\s/.test(part.text)) text += "\n\n";
		text += part.text;
	}
	return text.trim();
}
