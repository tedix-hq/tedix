import type { OsRichTextNode } from "../schemas/os-output-document";

/** A heading that a table of contents lists. */
export interface DocumentContentsEntry {
	/** Where links to it go. */
	id: string;
	level: 1 | 2 | 3;
	text: string;
}

const headingText = (node: OsRichTextNode): string =>
	node.type === "hardBreak"
		? " "
		: node.marks?.some(({ type }) => type === "suggestDelete")
			? ""
			: (node.text ?? (node.content ?? []).map(headingText).join(""));

/**
 * The headings a table of contents lists: levels 1 to 3 that have words,
 * without the document's title. Empty when the document has no such table.
 */
export function documentContents(
	nodes: readonly OsRichTextNode[],
): Map<OsRichTextNode, DocumentContentsEntry> {
	const entries = new Map<OsRichTextNode, DocumentContentsEntry>();
	let wanted = false;
	const walk = (node: OsRichTextNode) => {
		if (node.type === "tableOfContents") wanted = true;
		else if (node.type === "heading") {
			const level = Number(node.attrs?.level);
			const text = headingText(node).replace(/\s+/g, " ").trim();
			if (
				text &&
				node.attrs?.variant !== "title" &&
				(level === 1 || level === 2 || level === 3)
			)
				entries.set(node, { id: `heading-${entries.size + 1}`, level, text });
		} else node.content?.forEach(walk);
	};
	nodes.forEach(walk);
	return wanted ? entries : new Map();
}

/** The table of contents as a nested Markdown list of its headings. */
export function contentsMarkdown(nodes: readonly OsRichTextNode[]): string {
	const entries = [...documentContents(nodes).values()];
	const top = Math.min(...entries.map(({ level }) => level));
	const used = new Map<string, number>();
	return entries
		.map(({ level, text }) => {
			// The address GitHub and most Markdown readers give a heading.
			const slug = text
				.toLowerCase()
				.replace(/[^\p{L}\p{N}\s_-]/gu, "")
				.replace(/\s/g, "-");
			const seen = used.get(slug) ?? 0;
			used.set(slug, seen + 1);
			return `${"  ".repeat(level - top)}- [${text.replace(/[\\`*_[\]<>]/g, "\\$&")}](#${encodeURI(seen ? `${slug}-${seen}` : slug)})`;
		})
		.join("\n");
}
