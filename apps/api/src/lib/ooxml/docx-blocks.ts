import {
	documentCellFill,
	documentSpacing,
} from "@tedix/api-contract/utils/os-document-html";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import type { BlockSuggestions } from "@tedix/document-model/suggestion-marks";
import {
	changedEnd,
	changedFormat,
	changedRuns,
	inlineChange,
} from "./docx-changes";
import { imageRunXml } from "./docx-images";
import { checkboxXml, commentedRun, inlineRuns, runXml } from "./docx-inline";
import type { DocumentAssets } from "./docx-package-types";
import {
	BULLET_NUM_ID,
	FIRST_ORDERED_NUM_ID,
	headingStyle,
} from "./docx-styles";

interface ParagraphOptions {
	style?: string;
	beforeTwips?: number;
	afterTwips?: number;
	numId?: number;
	level?: number;
	alignment?: string;
	/** Block indent level outside lists; 40 CSS px (600 twips) per level. */
	indent?: number;
	/** On the same page as the next line: a picture with its caption. */
	keepNext?: boolean;
	/** Where a page number at the right edge ends, in twips. */
	numberAt?: number;
	/** The tracked change of the mark that ends it. */
	end?: string;
	/** The tracked change of its own formatting. */
	change?: string;
}

/** The style, place and indent of a line of text. */
function lineOptions(
	type: string,
	attrs: OsRichTextNode["attrs"] = {},
	inherited: ParagraphOptions,
): ParagraphOptions {
	const options = { ...inherited };
	const { textAlign } = attrs;
	if (
		typeof textAlign === "string" &&
		["left", "center", "right", "justify"].includes(textAlign)
	)
		options.alignment = textAlign;
	const indent = Number(attrs.indent);
	if (indent > 0) options.indent = indent;
	if (type === "heading") {
		options.beforeTwips = documentSpacing(attrs.beforeTwips);
		options.afterTwips = documentSpacing(attrs.afterTwips);
		const level = Number(attrs.level ?? 1);
		options.style =
			level === 1 && attrs.variant === "title"
				? "Title"
				: headingStyle(Number.isFinite(level) ? level : 1);
	} else if (type === "codeBlock") options.style = "CodeBlock";
	else if (attrs.caption) options.style = "Caption";
	return options;
}

export function paragraphXml(
	runs: string,
	options: ParagraphOptions = {},
): string {
	const properties = [
		paragraphProperties(options),
		options.end ? `<w:rPr>${options.end}</w:rPr>` : "",
		options.change ?? "",
	].join("");
	return `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ""}${runs}</w:p>`;
}

function paragraphProperties(options: ParagraphOptions): string {
	const spacing = (["before", "after"] as const).flatMap((edge) => {
		const value = options[`${edge}Twips`];
		return value === undefined ? [] : [`w:${edge}="${value}"`];
	});
	return [
		options.style ? `<w:pStyle w:val="${options.style}"/>` : "",
		options.keepNext ? "<w:keepNext/>" : "",
		options.numId
			? `<w:numPr><w:ilvl w:val="${options.level ?? 0}"/><w:numId w:val="${options.numId}"/></w:numPr>`
			: "",
		options.numberAt
			? `<w:tabs><w:tab w:val="right" w:leader="dot" w:pos="${options.numberAt}"/></w:tabs>`
			: "",
		spacing.length ? `<w:spacing ${spacing.join(" ")}/>` : "",
		options.indent
			? `<w:ind w:left="${Math.min(8, Math.trunc(options.indent)) * 600}"/>`
			: "",
		options.alignment
			? `<w:jc w:val="${options.alignment === "justify" ? "both" : options.alignment}"/>`
			: "",
	].join("");
}

/** The change of the table or other part a line is in, when that is one. */
const around = (line: OsRichTextNode, assets: DocumentAssets) =>
	line.attrs?.suggest ? undefined : assets.changes.get(line)?.all;

const suggestOf = (node: OsRichTextNode) =>
	(node.attrs?.suggest ?? {}) as BlockSuggestions;

/** How a line was before someone suggested other formatting or a list for it. */
function formatChange(
	format: NonNullable<BlockSuggestions["format"]>,
	now: ParagraphOptions,
	outer: ParagraphOptions,
	assets: DocumentAssets,
): string {
	const { type, attrs, list } = format.was;
	const places = list?.filter((level) => level.list !== "taskList");
	const last = list?.at(-1);
	let before = list ? {} : outer;
	if (places?.length && last?.list !== "taskList") {
		const level = Math.min(places.length - 1, 8);
		let numId = BULLET_NUM_ID;
		if (last!.list === "orderedList") {
			// It goes on counting where the list before it stopped.
			const lists = assets.orderedLists;
			let index =
				last!.starts === 2
					? -1
					: lists.findLastIndex((one) => one.level === level);
			if (index < 0)
				index =
					lists.push({ level, start: Number(last!.attrs.start) || 1 }) - 1;
			numId = FIRST_ORDERED_NUM_ID + index;
		}
		before = { style: "ListParagraph", numId, level };
	}
	const was = paragraphProperties(lineOptions(type, attrs, before));
	return was === paragraphProperties(now)
		? ""
		: changedFormat("pPr", format, was, assets);
}
function taskChange(
	line: OsRichTextNode,
	now: ParagraphOptions,
	assets: DocumentAssets,
): string {
	const { format } = suggestOf(line);
	return format ? formatChange(format, now, now, assets) : "";
}

/**
 * The checkbox of a line. Word cannot track that one was ticked, so it is as
 * it was until someone accepts that.
 */
function checkboxRuns(
	item: OsRichTextNode,
	line: OsRichTextNode,
	assets: DocumentAssets,
): string {
	const { format } = suggestOf(line);
	const was = format?.was.list?.at(-1);
	const before = was?.list === "taskList" ? was : undefined;
	return changedRuns(
		checkboxXml(
			++assets.checkboxCount,
			(before?.item ?? item.attrs)?.checked === true,
		),
		assets.changes.get(line)?.all ??
			(format?.was.list && !before ? { insert: format } : undefined),
		assets,
	);
}

const field = (type: "begin" | "separate" | "end", more = "") =>
	`<w:r><w:fldChar w:fldCharType="${type}"${more}/></w:r>`;
const instruction = (text: string) =>
	`<w:r><w:instrText xml:space="preserve"> ${text} </w:instrText></w:r>`;

/** The line's words, marked when a table of contents leads to it. */
function bookmarked(node: OsRichTextNode, assets: DocumentAssets): string {
	const runs = inlineRuns(node.content, assets, around(node, assets));
	const entry = assets.contents.get(node);
	if (!entry) return runs;
	// Apart from the ids of tracked changes, which count up from 1.
	const id = 1_000_000 + Number(entry.id.replace(/\D/g, ""));
	return `<w:bookmarkStart w:id="${id}" w:name="${wordBookmark(entry.id)}"/>${runs}<w:bookmarkEnd w:id="${id}"/>`;
}
const wordBookmark = (id: string) => `_Toc${id.replace(/\D/g, "")}`;

/**
 * Word's own table of contents, so its "Update Table" works. Only Word knows
 * the page numbers: "dirty" has it fill them in when the file is opened.
 */
function contentsXml(assets: DocumentAssets): string[] {
	const entries = [...assets.contents.values()];
	const start = `${field("begin", ' w:dirty="true"')}${instruction('TOC \\o "1-3" \\h \\z')}${field("separate")}`;
	const lines = entries.map(({ id, level, text }, index) =>
		paragraphXml(
			`${index ? "" : start}<w:hyperlink w:anchor="${wordBookmark(id)}" w:history="1">${runXml(text)}<w:r><w:tab/></w:r>${field("begin")}${instruction(`PAGEREF ${wordBookmark(id)} \\h`)}${field("separate")}${field("end")}</w:hyperlink>`,
			{ style: `TOC${level}`, numberAt: assets.textWidth },
		),
	);
	return [
		'<w:sdt><w:sdtPr><w:docPartObj><w:docPartGallery w:val="Table of Contents"/><w:docPartUnique/></w:docPartObj></w:sdtPr><w:sdtContent>',
		...(lines.length ? lines : [paragraphXml(start)]),
		`${paragraphXml(field("end"))}</w:sdtContent></w:sdt>`,
	];
}

/** Flatten a Tiptap block node into Word body XML. */
export function richTextParagraphs(
	node: OsRichTextNode,
	assets: DocumentAssets,
	inherited: ParagraphOptions = {},
): string[] {
	const outer = inherited;
	inherited = lineOptions(node.type, node.attrs, outer);
	const { format } = suggestOf(node);
	if (format && node.type !== "image")
		inherited.change = formatChange(format, inherited, outer, assets);
	const changes = assets.changes.get(node);
	const end = () => ({ end: changedEnd(changes?.end, assets) });
	switch (node.type) {
		case "table": {
			let columns = 0;
			const gridWidths: number[] = [];
			// A cell merged downwards repeats as an empty continued cell below.
			const below = new Map<number, { rows: number; span: number }>();
			const rows = (node.content ?? [])
				.map((row) => {
					let rowColumns = 0;
					const continued = () => {
						let xml = "";
						for (;;) {
							const merged = below.get(rowColumns);
							if (!merged) return xml;
							xml += `<w:tc><w:tcPr>${merged.span > 1 ? `<w:gridSpan w:val="${merged.span}"/>` : ""}<w:vMerge/></w:tcPr><w:p/></w:tc>`;
							if (--merged.rows < 1) below.delete(rowColumns);
							rowColumns += merged.span;
						}
					};
					const starts: [number, { rows: number; span: number }][] = [];
					const cells = (row.content ?? [])
						.map((cell) => {
							const span = Math.max(
								1,
								Math.min(64, Number(cell.attrs?.colspan) || 1),
							);
							const before = continued();
							const rowspan = Math.max(
								1,
								Math.min(1000, Number(cell.attrs?.rowspan) || 1),
							);
							if (rowspan > 1)
								starts.push([rowColumns, { rows: rowspan - 1, span }]);
							const widths = Array.isArray(cell.attrs?.colwidth)
								? cell.attrs.colwidth
										.slice(0, span)
										.map((value) =>
											typeof value === "number" && value >= 40 && value <= 2000
												? Math.round(value * 15)
												: 0,
										)
								: [];
							for (const [index, width] of widths.entries())
								if (width && !gridWidths[rowColumns + index])
									gridWidths[rowColumns + index] = width;
							const width =
								widths.length === span && widths.every(Boolean)
									? widths.reduce((total, width) => total + width, 0)
									: 0;
							rowColumns += span;
							const body = (cell.content ?? []).flatMap((child) =>
								richTextParagraphs(child, assets),
							);
							const fill = documentCellFill(cell.attrs?.cellFill)
								?.slice(1)
								.toUpperCase();
							return `${before}<w:tc><w:tcPr>${width ? `<w:tcW w:w="${width}" w:type="dxa"/>` : ""}${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ""}${rowspan > 1 ? '<w:vMerge w:val="restart"/>' : ""}${fill ? `<w:shd w:val="clear" w:fill="${fill}"/>` : cell.type === "tableHeader" ? '<w:shd w:fill="EEEEEE"/>' : ""}${changedEnd(suggestOf(cell), assets).replace(/<w:(ins|del) /g, (_tag, kind: string) => `<w:cell${kind === "ins" ? "Ins" : "Del"} `)}</w:tcPr>${body.join("") || "<w:p/>"}</w:tc>`;
						})
						.join("")
						.concat(continued());
					for (const [column, merged] of starts) below.set(column, merged);
					columns = Math.max(columns, rowColumns);
					const header = row.content?.some(
						(cell) => cell.type === "tableHeader",
					);
					const properties = `${header ? "<w:tblHeader/>" : ""}${changedEnd(assets.changes.get(row)?.end, assets)}`;
					return `<w:tr>${properties ? `<w:trPr>${properties}</w:trPr>` : ""}${cells}</w:tr>`;
				})
				.join("");
			const sized = Array.from(
				{ length: columns },
				(_, index) => gridWidths[index] ?? 0,
			);
			const tableWidth =
				sized.length && sized.every(Boolean)
					? sized.reduce((total, width) => total + width, 0)
					: 0;
			const grid = sized
				.map((width) =>
					width ? `<w:gridCol w:w="${width}"/>` : "<w:gridCol/>",
				)
				.join("");
			return [
				`<w:tbl><w:tblPr>${tableWidth ? `<w:tblW w:w="${tableWidth}" w:type="dxa"/>` : '<w:tblW w:w="5000" w:type="pct"/>'}<w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map((edge) => `<w:${edge} w:val="single" w:sz="4" w:color="888888"/>`).join("")}</w:tblBorders>${tableWidth ? '<w:tblLayout w:type="fixed"/>' : ""}</w:tblPr><w:tblGrid>${grid}</w:tblGrid>${rows}</w:tbl>`,
			];
		}
		case "taskList":
			return (node.content ?? []).flatMap((item) =>
				(item.content ?? []).flatMap((child, index) =>
					child.type === "paragraph" && index === 0
						? [
								paragraphXml(
									checkboxRuns(item, child, assets) +
										inlineRuns(child.content, assets, around(child, assets)),
									{
										...inherited,
										change: taskChange(child, inherited, assets),
										end: changedEnd(assets.changes.get(child)?.end, assets),
									},
								),
							]
						: richTextParagraphs(child, assets, inherited),
				),
			);
		case "tableOfContents":
			return contentsXml(assets);
		case "heading":
		case "detailsSummary":
		case "paragraph":
			return [
				paragraphXml(bookmarked(node, assets), {
					...inherited,
					...end(),
				}),
			];
		case "blockquote":
			return (node.content ?? []).flatMap((child) =>
				richTextParagraphs(child, assets, { ...inherited, style: "Quote" }),
			);
		case "codeBlock": {
			const lines = [{ runs: "", end: "" }];
			for (const child of node.content ?? []) {
				const change = { ...around(node, assets), ...inlineChange(child) };
				let at = 0;
				for (const [index, text] of (child.text ?? "").split("\n").entries()) {
					if (index > 0) {
						lines.at(-1)!.end = changedEnd(change, assets);
						lines.push({ runs: "", end: "" });
					}
					lines.at(-1)!.runs += commentedRun(
						assets,
						child,
						(from, to) =>
							changedRuns(
								runXml(text.slice(from - at, to - at), { code: true }),
								change,
								assets,
							),
						at,
						at + text.length,
					);
					at += text.length + 1;
				}
			}
			if (!node.content?.length) return [];
			lines.at(-1)!.end = end().end;
			return lines.map(({ runs, end }) =>
				paragraphXml(runs, {
					style: "CodeBlock",
					...(inherited.indent ? { indent: inherited.indent } : {}),
					change: inherited.change,
					end,
				}),
			);
		}
		case "bulletList":
		case "orderedList": {
			const level = Math.min((inherited.level ?? -1) + 1, 8);
			let numId = BULLET_NUM_ID;
			if (node.type === "orderedList") {
				const start = node.attrs?.start;
				numId = FIRST_ORDERED_NUM_ID + assets.orderedLists.length;
				assets.orderedLists.push({
					level,
					start:
						typeof start === "number" &&
						Number.isInteger(start) &&
						Math.abs(start) <= 2_147_483_647
							? start
							: 1,
				});
			}
			return (node.content ?? []).flatMap((item) =>
				(item.content ?? []).flatMap((child) =>
					richTextParagraphs(child, assets, {
						style: "ListParagraph",
						numId,
						level,
					}),
				),
			);
		}
		case "image":
			return [
				paragraphXml(
					changedRuns(imageRunXml(node, assets), changes?.all, assets),
					{ ...inherited, ...end() },
				),
			];
		case "pageBreak":
			return [
				paragraphXml(
					changedRuns('<w:r><w:br w:type="page"/></w:r>', changes?.all, assets),
					end(),
				),
			];
		case "horizontalRule":
			return [paragraphXml("", { style: "HorizontalRule", ...end() })];
		default: {
			if (typeof node.text === "string") {
				return [paragraphXml(runXml(node.text), inherited)];
			}
			if (node.content) {
				return node.content.flatMap((child) =>
					richTextParagraphs(child, assets, inherited),
				);
			}
			return [];
		}
	}
}
