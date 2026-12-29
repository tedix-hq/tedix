import { CHAT_DETAILS_LANGUAGE } from "@tedix/api-contract/utils/finished-work-reply";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { resolveChatMarkdownHref } from "@/components/chat-markdown-links";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

/** What a paste target picks from: rich text for a mail or Excel, else text. */
export type CopyContent = { text: string; html?: string };

type MarkdownNode = {
	type: string;
	value?: string;
	url?: string;
	alt?: string | null;
	lang?: string | null;
	depth?: number;
	ordered?: boolean | null;
	start?: number | null;
	checked?: boolean | null;
	align?: Array<"left" | "right" | "center" | null> | null;
	children?: MarkdownNode[];
};

const parser = unified().use(remarkParse).use(remarkGfm);

const CELL = "border:1px solid #c8c8c8;padding:4px 8px;vertical-align:top";

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function cell(
	tag: "th" | "td",
	html: string,
	align?: "left" | "right" | "center" | null,
): string {
	return `<${tag} style="${CELL}${align || tag === "th" ? `;text-align:${align ?? "left"}` : ""}">${html}</${tag}>`;
}

function table(rows: string[]): string {
	return `<table style="border-collapse:collapse">${rows.map((row) => `<tr>${row}</tr>`).join("")}</table>`;
}

function render(node: MarkdownNode): string {
	const inner = () => (node.children ?? []).map(render).join("");
	const wrap = (tag: string) => `<${tag}>${inner()}</${tag}>`;
	switch (node.type) {
		case "text":
		case "html":
			return escapeHtml(node.value ?? "").replaceAll("\n", "<br>");
		case "paragraph":
			return wrap("p");
		case "heading":
			return wrap(`h${node.depth ?? 1}`);
		case "strong":
			return wrap("strong");
		case "emphasis":
			return wrap("em");
		case "delete":
			return wrap("del");
		case "blockquote":
			return wrap("blockquote");
		case "inlineCode":
			return `<code>${escapeHtml(node.value ?? "")}</code>`;
		case "code":
			return node.lang === CHAT_DETAILS_LANGUAGE
				? replyHtml(node.value ?? "")
				: `<pre><code>${escapeHtml(node.value ?? "")}</code></pre>`;
		case "break":
			return "<br>";
		case "thematicBreak":
			return "<hr>";
		case "image":
			return escapeHtml(node.alt ?? "");
		case "link": {
			const href = resolveChatMarkdownHref(node.url)?.href;
			return href
				? `<a href="${escapeHtml(new URL(href, window.location.origin).href)}">${inner()}</a>`
				: inner();
		}
		case "list": {
			const start =
				node.ordered && node.start && node.start !== 1
					? ` start="${node.start}"`
					: "";
			const tag = node.ordered ? "ol" : "ul";
			return `<${tag}${start}>${inner()}</${tag}>`;
		}
		case "listItem": {
			// One paragraph is the item's own line, not a paragraph inside it.
			const items = (node.children ?? []).map((child, index) =>
				index === 0 && child.type === "paragraph"
					? (child.children ?? []).map(render).join("")
					: render(child),
			);
			const box =
				typeof node.checked === "boolean" ? (node.checked ? "☑ " : "☐ ") : "";
			return `<li>${box}${items.join("")}</li>`;
		}
		case "table":
			return table(
				(node.children ?? []).map((row, index) =>
					(row.children ?? [])
						.map((item, column) =>
							cell(
								index === 0 ? "th" : "td",
								(item.children ?? []).map(render).join(""),
								node.align?.[column],
							),
						)
						.join(""),
				),
			);
		case "definition":
			return "";
		default:
			return inner();
	}
}

/** A reply's Markdown as plain HTML that a mail or a document can paste. */
export function replyHtml(markdown: string): string {
	return render(parser.parse(sanitizeUntrustedText(markdown)) as MarkdownNode);
}

/** A table for a spreadsheet: cells split by tabs, and the same as HTML. */
export function tableContent(rows: string[][]): CopyContent {
	const lines = rows.map((row) =>
		row.map((value) => value.replace(/\s+/g, " ").trim()),
	);
	return {
		text: lines.map((row) => row.join("\t")).join("\n"),
		html: table(
			lines.map((row, index) =>
				row
					.map((value) => cell(index === 0 ? "th" : "td", escapeHtml(value)))
					.join(""),
			),
		),
	};
}
