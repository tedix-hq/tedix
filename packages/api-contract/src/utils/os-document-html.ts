import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { escapeHtml } from "./escape-html";
import { documentFootnoteLabel } from "./os-document";
import { documentColorCss } from "./os-document-colors";
import {
	documentContents,
	type DocumentContentsEntry,
} from "./os-document-contents";

export const OS_EXPORT_IMAGE_PATTERN =
	"^https://tedix\\.dev/_emdash/api/media/file/[A-Za-z0-9_-]+\\.(?:png|jpe?g|gif|webp)$";

export function isExportImage(source: string): boolean {
	return (
		/^data:image\/(?:png|jpeg|gif|webp|svg\+xml);/i.test(source) ||
		new RegExp(OS_EXPORT_IMAGE_PATTERN).test(source)
	);
}

export function safeCssColor(value: string | undefined): string | undefined {
	return value && /^(?:#[0-9a-f]{3,8}|rgba?\([0-9.,% ]+\))$/i.test(value)
		? value
		: undefined;
}

/** Word measures the space around a paragraph in twentieths of a point. */
export function documentSpacing(value: unknown): number | undefined {
	return typeof value === "number" &&
		Number.isInteger(value) &&
		value >= 0 &&
		value <= 7200
		? value
		: undefined;
}

export function documentSpacingCss(value: unknown, edge: "before" | "after") {
	const twips = documentSpacing(value);
	return twips === undefined
		? ""
		: `margin-${edge === "before" ? "top" : "bottom"}:calc(${twips / 15}px*var(--document-scale,1))`;
}

/** A flat cell fill can be used as CSS or emitted to an Office color. */
export function documentCellFill(value: unknown): string | undefined {
	return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value)
		? value
		: undefined;
}

export type ExportedWorkspaceFile = {
	name: string;
	src?: string;
};

/** The body of a document, with its tables of contents filled in. */
export function renderRichText(
	nodes: readonly OsRichTextNode[],
	workspaceFiles?: ReadonlyMap<OsRichTextNode, ExportedWorkspaceFile>,
): string {
	const contents = documentContents(nodes);
	return nodes
		.map((node) => renderRichTextNode(node, contents, workspaceFiles))
		.join("");
}

export function renderRichTextNode(
	node: OsRichTextNode,
	contents?: ReadonlyMap<OsRichTextNode, DocumentContentsEntry>,
	workspaceFiles?: ReadonlyMap<OsRichTextNode, ExportedWorkspaceFile>,
): string {
	if (node.type === "text") {
		let value = escapeHtml(node.text ?? "");
		// Innermost, so that it is smaller than a size the words have.
		if (node.marks?.some(({ type }) => type === "superscript"))
			value = `<sup>${value}</sup>`;
		else if (node.marks?.some(({ type }) => type === "subscript"))
			value = `<sub>${value}</sub>`;
		for (const mark of node.marks ?? []) {
			switch (mark.type) {
				case "bold":
					value = `<strong>${value}</strong>`;
					break;
				case "italic":
					value = `<em>${value}</em>`;
					break;
				case "underline":
					value = `<u>${value}</u>`;
					break;
				case "strike":
					value = `<s>${value}</s>`;
					break;
				case "code":
					value = `<code>${value}</code>`;
					break;
				case "highlight": {
					const color = safeCssColor(
						documentColorCss(mark.attrs?.color, "highlight", "light"),
					);
					value = color
						? `<mark style="background:${color}">${value}</mark>`
						: `<mark>${value}</mark>`;
					break;
				}
				case "link": {
					const href = mark.attrs?.href;
					if (typeof href === "string" && /^(https?:\/\/|mailto:)/i.test(href))
						value = `<a href="${escapeHtml(href)}">${value}</a>`;
					break;
				}
				case "textStyle": {
					const color = safeCssColor(
						documentColorCss(mark.attrs?.color, "text", "light"),
					);
					const size = mark.attrs?.fontSize;
					const family = mark.attrs?.fontFamily;
					const styles = [
						color ? `color:${color}` : "",
						typeof size === "string" && /^\d+(?:\.\d+)?px$/.test(size)
							? // A page has smaller text than a screen; Markdown has neither.
								`font-size:${contents ? `calc(${size}*var(--document-scale,1))` : size}`
							: "",
						typeof family === "string" && /^[a-zA-Z0-9 ,'"-]+$/.test(family)
							? `font-family:${escapeHtml(family)}`
							: "",
					].filter(Boolean);
					if (styles.length)
						value = `<span style="${styles.join(";")}">${value}</span>`;
					break;
				}
			}
		}
		return value;
	}
	const children = (node.content ?? [])
		.map((child) => renderRichTextNode(child, contents, workspaceFiles))
		.join("");
	const indent = Math.min(8, Math.trunc(Number(node.attrs?.indent) || 0));
	const blockStyles = [
		["left", "center", "right", "justify"].includes(
			String(node.attrs?.textAlign),
		)
			? `text-align:${String(node.attrs?.textAlign)}`
			: "",
		indent > 0 ? `margin-left:${indent * 40}px` : "",
		node.type === "heading" &&
			documentSpacingCss(node.attrs?.beforeTwips, "before"),
		node.type === "heading" &&
			documentSpacingCss(node.attrs?.afterTwips, "after"),
	].filter(Boolean);
	const alignment = blockStyles.length
		? ` style="${blockStyles.join(";")}"`
		: "";
	switch (node.type) {
		case "heading": {
			const level = Math.min(4, Math.max(1, Number(node.attrs?.level) || 2));
			const title =
				level === 1 && node.attrs?.variant === "title"
					? ' class="doc-title"'
					: "";
			const entry = contents?.get(node);
			return `<h${level}${entry ? ` id="${entry.id}"` : ""}${title}${alignment}>${children}</h${level}>`;
		}
		case "table":
			return `<table><tbody>${children}</tbody></table>`;
		case "tableRow":
			return `<tr>${children}</tr>`;
		case "tableHeader":
		case "tableCell": {
			const tag = node.type === "tableHeader" ? "th" : "td";
			const width = Array.isArray(node.attrs?.colwidth)
				? Number(node.attrs.colwidth[0])
				: 0;
			const colspan = Math.max(
				1,
				Math.min(64, Number(node.attrs?.colspan) || 1),
			);
			const rowspan = Math.max(
				1,
				Math.min(1000, Number(node.attrs?.rowspan) || 1),
			);
			const fill = documentCellFill(node.attrs?.cellFill);
			const style = [
				width >= 40 && width <= 2000 ? `width:${width}px` : "",
				fill ? `background-color:${fill}` : "",
			]
				.filter(Boolean)
				.join(";");
			return `<${tag} colspan="${colspan}" rowspan="${rowspan}"${style ? ` style="${style}"` : ""}>${children}</${tag}>`;
		}
		case "callout":
			return `<aside>${children}</aside>`;
		case "details":
			return `<details open>${children}</details>`;
		case "detailsSummary":
			return `<summary>${children}</summary>`;
		case "detailsContent":
			return `<div>${children}</div>`;
		case "taskList":
			return `<ul style="list-style:none">${children}</ul>`;
		case "taskItem":
			return `<li style="display:flex;align-items:baseline;gap:.45em"><span>${node.attrs?.checked === true ? "☑" : "☐"}</span><div style="min-width:0">${children}</div></li>`;
		case "paragraph":
			// A paragraph left blank is a line of space in the editor.
			return `<p${node.attrs?.caption ? ' class="doc-caption"' : ""}${alignment}>${children.trim() ? children : "<br>"}</p>`;
		case "bulletList":
			return `<ul>${children}</ul>`;
		case "orderedList": {
			const start = Number(node.attrs?.start);
			return `<ol${Number.isSafeInteger(start) && start > 0 ? ` start="${start}"` : ""}>${children}</ol>`;
		}
		case "listItem":
			return `<li>${children}</li>`;
		case "blockquote":
			return `<blockquote>${children}</blockquote>`;
		case "codeBlock":
			return `<pre${alignment}><code${typeof node.attrs?.language === "string" && node.attrs.language ? ` data-language="${escapeHtml(node.attrs.language)}"` : ""}>${children}</code></pre>`;
		case "horizontalRule":
			return "<hr>";
		case "tableOfContents":
			return `<nav class="doc-contents" aria-label="Table of contents">${[
				...(contents?.values() ?? []),
			]
				.map(
					({ id, level, text }) =>
						`<a href="#${id}" data-level="${level}"><span>${escapeHtml(text)}</span><i></i><b data-page-of="${id}"></b></a>`,
				)
				.join("")}</nav>`;
		case "hardBreak":
			return "<br>";
		case "pageBreak":
			return '<div style="break-after:page" role="separator" aria-label="Page break"></div>';
		case "footnoteReference":
			return escapeHtml(documentFootnoteLabel(node.attrs?.text));
		case "workspaceFile": {
			const file = workspaceFiles?.get(node);
			if (!file) return "";
			const name = escapeHtml(file.name);
			return file.src
				? `<figure class="doc-workspace-photo"><img src="${escapeHtml(file.src)}" alt="${name}"><figcaption>${name}</figcaption></figure>`
				: `<p class="doc-caption">${name} — preview unavailable</p>`;
		}
		case "inlineImage":
		case "image": {
			const source = typeof node.attrs?.src === "string" ? node.attrs.src : "";
			if (!isExportImage(source)) return "";
			const alt =
				typeof node.attrs?.alt === "string" ? node.attrs.alt : "Document image";
			const dimensions = ["width", "height"]
				.map((key) => {
					const value = node.attrs?.[key];
					return typeof value === "number" &&
						Number.isFinite(value) &&
						value > 0
						? ` ${key}="${value}"`
						: "";
				})
				.join("");
			const { textAlign } = node.attrs ?? {};
			const side =
				node.type === "image" &&
				(textAlign === "center" || textAlign === "right")
					? ` style="display:block;margin-left:auto${textAlign === "center" ? ";margin-right:auto" : ""}"`
					: "";
			return `<img src="${escapeHtml(source)}" alt="${escapeHtml(alt)}"${dimensions}${side}>`;
		}
		default:
			return children;
	}
}
