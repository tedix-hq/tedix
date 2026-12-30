import { WORD_FIELD_TAG } from "@tedix/api-contract/utils/office-file-format";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { documentColorCss } from "@tedix/api-contract/utils/os-document-colors";
import type {
	BlockSuggestions,
	Suggester,
} from "@tedix/document-model/suggestion-marks";
import { changedFormat, changedRuns, inlineChange } from "./docx-changes";
import { imageRunXml } from "./docx-images";
import { type DocumentAssets, REL_NS } from "./docx-package-types";
import { xmlEscape } from "./zip";

interface RunFormat {
	bold?: boolean;
	italic?: boolean;
	underline?: boolean;
	strike?: boolean;
	raised?: "superscript" | "subscript";
	code?: boolean;
	fontSize?: number;
	fontFamily?: string;
	color?: string;
	highlight?: string;
}

function runProperties(format: RunFormat): string {
	const fontFamily = format.code ? "Consolas" : format.fontFamily;
	return [
		fontFamily
			? `<w:rFonts w:ascii="${xmlEscape(fontFamily)}" w:hAnsi="${xmlEscape(fontFamily)}"/>`
			: "",
		format.bold ? "<w:b/>" : "",
		format.italic ? "<w:i/>" : "",
		format.strike ? "<w:strike/>" : "",
		format.color ? `<w:color w:val="${format.color}"/>` : "",
		format.fontSize &&
		Number.isFinite(format.fontSize) &&
		format.fontSize > 0 &&
		format.fontSize <= 512
			? `<w:sz w:val="${Math.round(format.fontSize * 1.5)}"/>`
			: "",
		format.underline ? '<w:u w:val="single"/>' : "",
		format.highlight
			? `<w:shd w:val="clear" w:fill="${format.highlight}"/>`
			: "",
		format.raised ? `<w:vertAlign w:val="${format.raised}"/>` : "",
	].join("");
}

export function runXml(
	text: string,
	format: RunFormat = {},
	/** The tracked change of its formatting. */
	change = "",
): string {
	if (text.length === 0) return "";
	const properties = runProperties(format) + change;
	// A hard break inside a run is how Word keeps a multi-line value in one
	// paragraph; splitting on it keeps line structure without inventing
	// paragraphs the author never made.
	const body = text
		.split("\n")
		.map((line) =>
			line
				.split("\t")
				.map((part) => `<w:t xml:space="preserve">${xmlEscape(part)}</w:t>`)
				.join("<w:tab/>"),
		)
		.join("<w:br/>");
	return `<w:r>${properties ? `<w:rPr>${properties}</w:rPr>` : ""}${body}</w:r>`;
}

function hexColor(
	value: unknown,
	kind: "text" | "highlight",
): string | undefined {
	if (typeof value === "string" && value.startsWith("palette:"))
		value = documentColorCss(value, kind, "light");
	if (
		typeof value !== "string" ||
		!/^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(value)
	)
		return undefined;
	const hex = value.slice(1);
	return hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
}

function wordFont(stack: string): string {
	const family = stack
		.split(",")[0]!
		.trim()
		.replace(/^["']|["']$/g, "");
	return (
		(
			{
				"ui-monospace": "Consolas",
				monospace: "Consolas",
				"sans-serif": "Calibri",
				serif: "Georgia",
			} as Record<string, string>
		)[family] ?? family
	);
}

function runFormat(list: OsRichTextNode["marks"] = []): RunFormat {
	const marks = new Set(list.map((mark) => mark.type));
	const style = list.find((mark) => mark.type === "textStyle")?.attrs;
	return {
		fontSize:
			typeof style?.fontSize === "string" &&
			/^\d+(?:\.\d+)?px$/.test(style.fontSize)
				? Number.parseFloat(style.fontSize)
				: undefined,
		fontFamily:
			typeof style?.fontFamily === "string"
				? wordFont(style.fontFamily)
				: undefined,
		color: hexColor(style?.color, "text"),
		highlight: hexColor(
			list.find((mark) => mark.type === "highlight")?.attrs?.color,
			"highlight",
		),
		bold: marks.has("bold") || marks.has("strong"),
		italic: marks.has("italic") || marks.has("em"),
		underline: marks.has("underline"),
		strike: marks.has("strike") || marks.has("strikethrough"),
		raised: marks.has("superscript")
			? "superscript"
			: marks.has("subscript")
				? "subscript"
				: undefined,
		code: marks.has("code"),
	};
}

/** On the name of an empty field; it exists only on the way into a file. */
export const FIELD_MARK = "documentField";

/**
 * An empty field as a content control. Word takes the whole name on a click,
 * and typing leaves ordinary text behind.
 */
function fieldXml(
	name: string,
	kind: unknown,
	properties: string,
	run: string,
	assets: DocumentAssets,
): string {
	const title = xmlEscape(name);
	return (
		`<w:sdt><w:sdtPr>${properties ? `<w:rPr>${properties}</w:rPr>` : ""}<w:alias w:val="${title}"/><w:tag w:val="${WORD_FIELD_TAG}${kind}"/><w:id w:val="${++assets.checkboxCount}"/>` +
		`<w:temporary/><w:showingPlcHdr/><w:text${kind === "lines" ? ' w:multiLine="1"' : ""}/></w:sdtPr><w:sdtContent>${run}</w:sdtContent></w:sdt>`
	);
}

/** Collect the inline runs of a Tiptap node's children. */
export function inlineRuns(
	nodes: OsRichTextNode[] | undefined,
	assets: DocumentAssets,
	within?: BlockSuggestions,
): string {
	if (!nodes) return "";
	return nodes
		.map((node) => {
			const tracked = (xml: string) =>
				changedRuns(
					xml,
					// All of a new or deleted table is, without saying so itself.
					{ ...within, ...inlineChange(node) },
					assets,
				);
			return commentedRun(assets, node, (from, to) => {
				if (node.type === "hardBreak") return tracked("<w:r><w:br/></w:r>");
				if (node.type === "inlineImage")
					return tracked(imageRunXml(node, assets));
				if (node.type === "footnoteReference") {
					const text = node.attrs?.text;
					if (typeof text !== "string") return "";
					const id = assets.footnotes.push(text);
					return tracked(
						`<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteReference w:id="${id}"/></w:r>`,
					);
				}
				if (typeof node.text === "string") {
					const format = node.marks?.find(
						({ type }) => type === "suggestFormat",
					)?.attrs as (Suggester & { was: string }) | undefined;
					const text = node.text.slice(from, to);
					const words = tracked(
						runXml(
							text,
							runFormat(node.marks),
							changedFormat(
								"rPr",
								format,
								format ? runProperties(runFormat(JSON.parse(format.was))) : "",
								assets,
							),
						),
					);
					const field = node.marks?.find(({ type }) => type === FIELD_MARK);
					const run = field
						? fieldXml(
								node.text,
								field.attrs?.kind,
								runProperties(runFormat(node.marks)),
								words,
								assets,
							)
						: words;
					const href = node.marks?.find((mark) => mark.type === "link")?.attrs
						?.href;
					if (
						typeof href === "string" &&
						/^(https?:\/\/|mailto:)/i.test(href)
					) {
						const id = `link${assets.links.length + 1}`;
						assets.links.push({
							id,
							type: `${REL_NS}/hyperlink`,
							target: href,
							mode: "External",
						});
						return `<w:hyperlink r:id="${id}">${run}</w:hyperlink>`;
					}
					return run;
				}
				// An unexpected inline wrapper still contributes its text.
				return inlineRuns(node.content, assets, within);
			});
		})
		.join("");
}

// Word stores interactive checkboxes as inline content controls with distinct IDs.
export function checkboxXml(id: number, checked: boolean): string {
	return (
		`<w:sdt><w:sdtPr><w:id w:val="${id}"/><w14:checkbox><w14:checked w14:val="${checked ? 1 : 0}"/>` +
		'<w14:checkedState w14:val="2611" w14:font="Segoe UI Symbol"/><w14:uncheckedState w14:val="2610" w14:font="Segoe UI Symbol"/>' +
		`</w14:checkbox></w:sdtPr><w:sdtContent>${runXml(checked ? "☑" : "☐", { fontFamily: "Segoe UI Symbol" })}</w:sdtContent></w:sdt>` +
		runXml(" ")
	);
}

export function commentedRun(
	assets: DocumentAssets,
	node: OsRichTextNode,
	render: (from: number, to: number) => string,
	from = 0,
	to = node.text?.length ?? 1,
): string {
	let xml = "";
	let at = from;
	for (const boundary of assets.commentBoundaries?.get(node) ?? []) {
		if (boundary.offset < from || boundary.offset > to) continue;
		if (at < boundary.offset) xml += render(at, boundary.offset);
		xml += boundary.xml;
		at = boundary.offset;
	}
	return xml + (at < to ? render(at, to) : "");
}
