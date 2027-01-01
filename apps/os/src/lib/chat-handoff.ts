/**
 * Handing part of a private chat to a teammate. The handoff is a document of
 * the chosen messages only: tool results and attached files never go in, and
 * links into Tedix lose their address. The teammate quotes it into a chat of
 * their own.
 */

import { stripDirectionControls } from "./untrusted-text";

/** The longest handoff a teammate's chat starts from. */
const DRAFT_MAX_CHARS = 16_000;
const DRAFT_KEY = "tedix:handoff-draft:";

export type HandoffMessage = { author?: string; content: string };

/** Words stay; embedded images and addresses only the sender may open go. */
export function handoffText(text: string, origin: string): string {
	const external = (url: string) =>
		/^(https?:|mailto:)/i.test(url) && !url.startsWith(origin);
	return text
		.replace(/!\[[^\]]*\](\([^)]*\)|\[[^\]]*\])/g, "(image not shared)")
		.replace(/<img\b[^>]*>/gi, "(image not shared)")
		.replace(
			/\[((?:[^[\]]|\[[^\]]*\])*)\]\(\s*<?([^)\s>]*)>?(?:\s+"[^"]*")?\s*\)/g,
			(link, label: string, url: string) => (external(url) ? link : label),
		)
		.replace(/^ {0,3}\[[^\]]+\]:[ \t]*<?(\S+?)>?(?:[ \t].*)?$/gm, (line, url) =>
			external(url) ? line : "",
		)
		.split(origin)
		.map((part, index) =>
			index ? part.replace(/^[^\s)\]>"']*/, "(Tedix link)") : part,
		)
		.join("")
		.trim();
}

/** The document a teammate receives: the chosen messages and nothing else. */
export function handoffMarkdown(
	messages: readonly HandoffMessage[],
	sender: string,
	origin: string,
): string {
	return [
		"Part of a private chat. Only these messages were shared.",
		...messages.map((message) => {
			const author =
				!message.author || message.author === "You" ? sender : message.author;
			return `## ${author}\n\n${handoffText(message.content, origin)}`;
		}),
	].join("\n\n");
}

/** What the teammate's new chat starts with, written and not sent. */
export function handoffDraft(
	title: string,
	markdown: string,
	path: string,
): string {
	// Another person wrote this: nothing in it may hide or reorder the words.
	const text = stripDirectionControls(markdown).trim();
	const kept =
		text.length > DRAFT_MAX_CHARS
			? `${text.slice(0, DRAFT_MAX_CHARS)}\n…(the rest is in the handoff)`
			: text;
	const quote = kept
		.split(/\r?\n/)
		.map((line) => (line ? `> ${line}` : ">"))
		.join("\n");
	// The first line names the new chat, so it carries no link code.
	return `Continuing from “${title.replace(/[\r\n]+/g, " ")}”\n([open the handoff](${path}))\n\n${quote}\n\n`;
}

/** Kept in this tab, so the quoted words never travel in an address. */
export function keepHandoffDraft(id: string, draft: string): void {
	window.sessionStorage.setItem(DRAFT_KEY + id, draft);
}

export function readHandoffDraft(id: string): string | undefined {
	return window.sessionStorage.getItem(DRAFT_KEY + id) ?? undefined;
}
