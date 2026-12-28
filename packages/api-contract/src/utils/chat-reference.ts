/**
 * A reference to another workspace chat, written into a message as an ordinary
 * same-origin Markdown link: `[@Title](/chat?conversation=ws:<workspace>:<chat>)`.
 * The message carries only the reference; the agent reads the chat on demand,
 * with the sender's access. Both ends share this grammar.
 */

import { fromMarkdown } from "mdast-util-from-markdown";

export interface ChatReference {
	workspaceId: string;
	conversationId: string;
	/** The sender confirmed this private chat may be read into a shared one. */
	shareConfirmed: boolean;
}

const HREF =
	/^\/chat\?conversation=ws(?::|%3A)([A-Za-z0-9_-]{1,64})(?::|%3A)([A-Za-z0-9_-]{1,64})(&share=confirmed)?$/i;

const CONFIRMED = "&share=confirmed";

export function parseChatReferenceHref(href: string): ChatReference | null {
	const match = HREF.exec(href.trim());
	return match
		? {
				workspaceId: match[1]!,
				conversationId: match[2]!,
				shareConfirmed: Boolean(match[3]),
			}
		: null;
}

export function formatChatReference(
	title: string,
	workspaceId: string,
	conversationId: string,
): string {
	const label =
		title
			.replace(/[[\]\\`<>*_\s]+/g, " ")
			.trim()
			.slice(0, 80) || "Chat";
	return `[@${label}](/chat?conversation=ws:${workspaceId}:${conversationId})`;
}

type MarkdownNode = {
	type: string;
	url?: string;
	children?: MarkdownNode[];
	position?: { start: { offset?: number }; end: { offset?: number } };
};

function referenceLinks(content: string) {
	const links: { reference: ChatReference; start: number; end: number }[] = [];
	if (!content.includes("/chat?conversation=")) return links;
	// Links inside code are text, not references.
	const pending: MarkdownNode[] = [fromMarkdown(content)];
	while (pending.length > 0) {
		const node = pending.pop()!;
		const reference =
			node.type === "link" && node.url
				? parseChatReferenceHref(node.url)
				: null;
		const start = node.position?.start.offset;
		const end = node.position?.end.offset;
		// Only an `@` link, what the composer writes: a quote's "earlier chat"
		// link is a way back for the person, not something to read.
		if (
			reference &&
			start !== undefined &&
			end !== undefined &&
			content.startsWith("[@", start)
		)
			links.push({ reference, start, end });
		for (const child of node.children ?? []) pending.push(child);
	}
	return links.sort((a, b) => a.start - b.start);
}

export function parseChatReferences(content: string): ChatReference[] {
	return referenceLinks(content).map((link) => link.reference);
}

/** Rewrites each reference's confirmation: kept only where `confirmed` says so. */
export function markChatReferences(
	content: string,
	confirmed: (reference: ChatReference) => boolean,
): string {
	let next = content;
	for (const { reference, start, end } of referenceLinks(content).reverse()) {
		const bare = next.slice(start, end).replaceAll(CONFIRMED, "");
		const marked = confirmed(reference)
			? bare.replace(/\)$/, `${CONFIRMED})`)
			: bare;
		next = next.slice(0, start) + marked + next.slice(end);
	}
	return next;
}
