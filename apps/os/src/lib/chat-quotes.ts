/**
 * Passages quoted from replies that wait beside an unsent message. They are
 * kept like the draft itself and go out ahead of it as ordinary Markdown.
 */
import { useRef, useState } from "react";
import { getChatDraftItem, setChatDraftItem } from "./chat-draft-storage";

export interface ChatQuote {
	id: string;
	text: string;
	/** What the person says about the passage; may be empty. */
	comment: string;
}

const KEY = "tedix.workspace-chat.quotes.";

/** The Markdown for a quoted passage and what the person says about it. */
export function quoteMarkdown(text: string, comment = "") {
	return `${text
		.split("\n")
		.map((line) => (line.trim() ? `> ${line}` : ">"))
		.join("\n")}\n\n${comment ? `${comment}\n\n` : ""}`;
}

/** The message with its quotes written ahead of it. */
export function withQuotes(quotes: readonly ChatQuote[], text: string) {
	const quoted = quotes
		.map((quote) => quoteMarkdown(quote.text, quote.comment.trim()))
		.join("");
	return text.trim() ? quoted + text : quoted.trimEnd();
}

function readChatQuotes(draftKey: string): ChatQuote[] {
	try {
		return JSON.parse(getChatDraftItem(KEY + draftKey) ?? "[]") as ChatQuote[];
	} catch {
		return [];
	}
}

/** The quotes waiting in one message box. */
export function useChatQuotes(draftKey: string) {
	const [held, setHeld] = useState(() => ({
		draftKey,
		quotes: readChatQuotes(draftKey),
	}));
	const current =
		held.draftKey === draftKey
			? held
			: { draftKey, quotes: readChatQuotes(draftKey) };
	if (current !== held) setHeld(current);
	const latest = useRef(current);
	latest.current = current;
	const change = (update: (quotes: ChatQuote[]) => ChatQuote[]) => {
		const quotes = update(latest.current.quotes);
		latest.current = { draftKey, quotes };
		setHeld(latest.current);
		try {
			setChatDraftItem(
				KEY + draftKey,
				quotes.length ? JSON.stringify(quotes) : "",
			);
		} catch {
			// Without storage the quotes last as long as this page.
		}
	};
	return {
		quotes: current.quotes,
		add: (text: string, comment = "") =>
			change((quotes) => [
				...quotes,
				{ id: crypto.randomUUID(), text, comment },
			]),
		comment: (id: string, comment: string) =>
			change((quotes) =>
				quotes.map((quote) =>
					quote.id === id ? { ...quote, comment } : quote,
				),
			),
		remove: (id: string) =>
			change((quotes) => quotes.filter((quote) => quote.id !== id)),
		clear: () => change(() => []),
	};
}
