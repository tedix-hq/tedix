import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

/** Longest piece handed to the voice at once; some engines cut long ones off. */
const MAX_PIECE = 220;

const parser = unified().use(remarkParse).use(remarkGfm);

type MarkdownNode = {
	type: string;
	value?: string;
	alt?: string | null;
	url?: string;
	children?: MarkdownNode[];
};

/** The words of one paragraph, heading or cell, as the reply shows them. */
function words(node: MarkdownNode): string {
	switch (node.type) {
		case "text":
		case "inlineCode":
			return node.value ?? "";
		case "image":
			return node.alt ?? "";
		case "break":
			return " ";
		case "html":
		case "footnoteReference":
			return "";
		case "link": {
			const label = (node.children ?? []).map(words).join("");
			// A bare address is read as "link", not spelled out.
			return label === node.url ? "link" : label;
		}
		default:
			return (node.children ?? []).map(words).join("");
	}
}

function collect(node: MarkdownNode, lines: string[]) {
	switch (node.type) {
		case "code":
		case "html":
		case "definition":
		case "footnoteDefinition":
			return;
		case "paragraph":
		case "heading":
			lines.push(words(node));
			return;
		case "tableRow":
			lines.push((node.children ?? []).map(words).join(", "));
			return;
		default:
			for (const child of node.children ?? []) collect(child, lines);
	}
}

function pieces(line: string): string[] {
	const sentences = line.match(/.+?(?:[.!?…。！？]+["')\]]*(?=\s|$)|$)/gu);
	return (sentences ?? []).flatMap((sentence) => {
		const parts: string[] = [];
		let rest = sentence.trim();
		while (rest.length > MAX_PIECE) {
			const space = rest.lastIndexOf(" ", MAX_PIECE);
			const at = space > 0 ? space : MAX_PIECE;
			parts.push(rest.slice(0, at));
			rest = rest.slice(at).trimStart();
		}
		return rest ? [...parts, rest] : parts;
	});
}

/** A reply as the sentences to say, in order. Code blocks are left out. */
export function speakablePieces(markdown: string): string[] {
	const lines: string[] = [];
	collect(parser.parse(markdown) as MarkdownNode, lines);
	return lines.flatMap((line) => pieces(line.replace(/\s+/g, " ").trim()));
}
