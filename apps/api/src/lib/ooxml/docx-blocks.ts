import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { imageRunXml } from "./docx-images";
import { checkboxXml, inlineRuns, runXml } from "./docx-inline";
import type { DocumentAssets } from "./docx-package-types";
import {
	BULLET_NUM_ID,
	FIRST_ORDERED_NUM_ID,
	headingStyle,
} from "./docx-styles";

interface ParagraphOptions {
	style?: string;
	numId?: number;
	level?: number;
	alignment?: string;
	/** Block indent level outside lists; 40 CSS px (600 twips) per level. */
	indent?: number;
}

export function paragraphXml(
	runs: string,
	options: ParagraphOptions = {},
): string {
	const properties = [
		options.style ? `<w:pStyle w:val="${options.style}"/>` : "",
		options.numId
			? `<w:numPr><w:ilvl w:val="${options.level ?? 0}"/><w:numId w:val="${options.numId}"/></w:numPr>`
			: "",
		options.indent
			? `<w:ind w:left="${Math.min(8, Math.trunc(options.indent)) * 600}"/>`
			: "",
		options.alignment
			? `<w:jc w:val="${options.alignment === "justify" ? "both" : options.alignment}"/>`
			: "",
	].join("");
	return `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ""}${runs}</w:p>`;
}

/** Flatten a Tiptap block node into Word body XML. */
export function richTextParagraphs(
	node: OsRichTextNode,
	assets: DocumentAssets,
	inherited: ParagraphOptions = {},
): string[] {
	const alignment = node.attrs?.textAlign;
	if (
		typeof alignment === "string" &&
		["left", "center", "right", "justify"].includes(alignment)
	)
		inherited = { ...inherited, alignment };
	const indent = Number(node.attrs?.indent);
	if (indent > 0) inherited = { ...inherited, indent };
	switch (node.type) {
		case "table": {
			let columns = 0;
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
							const width = Array.isArray(cell.attrs?.colwidth)
								? Number(cell.attrs.colwidth[0])
								: 0;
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
							rowColumns += span;
							const body = (cell.content ?? []).flatMap((child) =>
								richTextParagraphs(child, assets),
							);
							return `${before}<w:tc><w:tcPr>${width >= 40 && width <= 2000 ? `<w:tcW w:w="${Math.round(width * 15)}" w:type="dxa"/>` : ""}${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ""}${rowspan > 1 ? '<w:vMerge w:val="restart"/>' : ""}${cell.type === "tableHeader" ? '<w:shd w:fill="EEEEEE"/>' : ""}</w:tcPr>${body.join("") || "<w:p/>"}</w:tc>`;
						})
						.join("")
						.concat(continued());
					for (const [column, merged] of starts) below.set(column, merged);
					columns = Math.max(columns, rowColumns);
					const header = row.content?.some(
						(cell) => cell.type === "tableHeader",
					);
					return `<w:tr>${header ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}${cells}</w:tr>`;
				})
				.join("");
			return [
				`<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map((edge) => `<w:${edge} w:val="single" w:sz="4" w:color="888888"/>`).join("")}</w:tblBorders></w:tblPr><w:tblGrid>${"<w:gridCol/>".repeat(columns)}</w:tblGrid>${rows}</w:tbl>`,
			];
		}
		case "taskList":
			return (node.content ?? []).flatMap((item) =>
				(item.content ?? []).flatMap((child, index) =>
					child.type === "paragraph" && index === 0
						? [
								paragraphXml(
									checkboxXml(
										++assets.checkboxCount,
										item.attrs?.checked === true,
									) + inlineRuns(child.content, assets),
									inherited,
								),
							]
						: richTextParagraphs(child, assets, inherited),
				),
			);
		case "heading": {
			const level = Number(node.attrs?.level ?? 1);
			return [
				paragraphXml(inlineRuns(node.content, assets), {
					...inherited,
					style:
						level === 1 && node.attrs?.variant === "title"
							? "Title"
							: headingStyle(Number.isFinite(level) ? level : 1),
				}),
			];
		}
		case "paragraph":
			return [paragraphXml(inlineRuns(node.content, assets), inherited)];
		case "blockquote":
			return (node.content ?? []).flatMap((child) =>
				richTextParagraphs(child, assets, { ...inherited, style: "Quote" }),
			);
		case "codeBlock":
			return (node.content ?? [])
				.flatMap((child) => (child.text ?? "").split("\n"))
				.map((line) =>
					paragraphXml(runXml(line, { code: true }), {
						style: "CodeBlock",
						...(inherited.indent ? { indent: inherited.indent } : {}),
					}),
				);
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
			return [paragraphXml(imageRunXml(node, assets), inherited)];
		case "pageBreak":
			return [paragraphXml('<w:r><w:br w:type="page"/></w:r>')];
		case "horizontalRule":
			return [paragraphXml("", { style: "HorizontalRule" })];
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
