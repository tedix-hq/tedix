import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import {
	OS_OUTPUT_COMMENT_THREADS_MAX,
	type ImportedWordComment,
	type WordCommentReview,
} from "@tedix/api-contract/schemas/os-output-comments";
import type {
	OsDocumentBlock,
	OsRichTextNode,
} from "@tedix/api-contract/schemas/os-output-document";
import type {
	OsWorkbookCell,
	OsWorkbookCellFormat,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	blocksFromRichText,
	normalizeOsDocumentInput,
	richTextFromBlocks,
} from "@tedix/api-contract/utils/os-document";
import {
	OS_DECK_MAX_SLIDES,
	OS_DOCUMENT_MAX_BLOCKS,
	OS_SHEET_CELL_MAX_LENGTH,
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
	OS_SLIDE_MAX_TEXT_CHARS,
} from "@tedix/api-contract/utils/os-output-limits";
import type {
	OfficeCell,
	OfficeDocumentBlock,
	OfficeFileContent,
	OfficeWordChange,
	OfficeWordMark,
	OfficeWordPart,
} from "@tedix/api-contract/utils/office-file-read";
import { lookFontCss } from "@tedix/api-contract/utils/os-document-look";
import { writtenField } from "@tedix/api-contract/utils/os-document-template";
import { deckFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { slideTextWithoutLinks } from "@tedix/api-contract/utils/presentation-links";
import { projectWorkbook } from "@tedix/api-contract/utils/workbook-literals";
import { getContrastColor } from "@tedix/design-tokens/color-contrast";
import { spreadsheetColumnLabel } from "@tedix/api-contract/utils/workbook-column-labels";
import {
	findPassage,
	isPassageLine,
	PASSAGE_MAX,
	passageAt,
	passageTextOf,
} from "@tedix/api-contract/utils/text-passage";

export type EditableCopyKind = "document" | "sheet" | "presentation";

export function editableCopyKind(content: OfficeFileContent): EditableCopyKind {
	return content.kind === "slides" ? "presentation" : content.kind;
}

/** "Budget.xlsx" becomes "Budget"; the copy is a Tedix file, not the upload. */
export function editableCopyTitle(filename: string): string {
	return filename.replace(/\.[a-z0-9]{2,5}$/i, "").trim() || "Untitled";
}

const clip = (text: string, max: number) =>
	text.length > max ? text.slice(0, max) : text;

/** Text the sheet would read as a number, a boolean or a formula stays text. */
function workbookCell(
	value: OfficeCell,
	formula?: string,
	format?: OsWorkbookCellFormat,
): OsWorkbookCell {
	if (formula !== undefined)
		return {
			input: clip(`=${formula}`, OS_SHEET_CELL_MAX_LENGTH),
			value:
				typeof value === "string"
					? clip(value, OS_SHEET_CELL_MAX_LENGTH)
					: value,
			format,
		};
	if (typeof value !== "string")
		return {
			input: value === null ? "" : String(value).toUpperCase(),
			value,
			format,
		};
	const text = clip(value, OS_SHEET_CELL_MAX_LENGTH);
	const trimmed = text.trim();
	const readsAsOther =
		format?.numberFormat === "date" ||
		text.startsWith("=") ||
		(text !== "" && trimmed === "") ||
		/^(true|false)$/i.test(trimmed) ||
		(trimmed !== "" && Number.isFinite(Number(trimmed)));
	return {
		input: text,
		value: text,
		format: readsAsOther ? { ...format, numberFormat: "text" } : format,
	};
}

function uniqueSheetName(name: string, used: Set<string>, index: number) {
	const base = clip(name.trim() || `Sheet${index + 1}`, 120);
	let candidate = base;
	for (let suffix = 2; used.has(candidate.toLowerCase()); suffix += 1)
		candidate = `${clip(base, 115)} (${suffix})`;
	used.add(candidate.toLowerCase());
	return candidate;
}

function documentTable(
	block: Extract<OfficeDocumentBlock, { type: "table" }>,
): OsRichTextNode[] {
	const gridWidth =
		block.columnSpans?.reduce(
			(max, row) =>
				Math.max(
					max,
					row.reduce((sum, span) => sum + span, 0),
				),
			0,
		) ?? 0;
	// Fall back to separate cells when the merged grid exceeds the table limit.
	const spans = gridWidth <= 64 ? block.columnSpans : undefined;
	const width = Math.min(
		64,
		block.rows.reduce(
			(max, row) => Math.max(max, row.length),
			spans ? gridWidth : 1,
		),
	);
	const pad = (row: string[]) =>
		Array.from({ length: width }, (_, index) => clip(row[index] ?? "", 4_000));
	const [head = [], ...rest] = block.rows;
	const tables: OsDocumentBlock[] = [];
	// A long table continues under the same header row.
	for (let start = 0; start === 0 || start < rest.length; start += 1_000)
		tables.push({
			type: "table",
			headers: pad(head),
			rows: rest.slice(start, start + 1_000).map(pad),
		});
	const nodes = richTextFromBlocks(tables).content;
	for (const { row, column, parts } of block.richCells ?? []) {
		const table = nodes[row === 0 ? 0 : Math.floor((row - 1) / 1_000)];
		const rowIndex = row === 0 ? 0 : ((row - 1) % 1_000) + 1;
		const cell = table?.content?.[rowIndex]?.content?.[column];
		if (cell)
			cell.content = wordParagraphNodes(parts, 4_000, { type: "paragraph" });
	}
	for (const { row, change } of block.rowChanges ?? []) {
		const table = nodes[row === 0 ? 0 : Math.floor((row - 1) / 1_000)];
		const node = table?.content?.[row === 0 ? 0 : ((row - 1) % 1_000) + 1];
		if (node) node.attrs = { ...node.attrs, suggest: suggested(change).block };
	}
	for (const { row, column, change } of block.cellChanges ?? []) {
		const table = nodes[row === 0 ? 0 : Math.floor((row - 1) / 1_000)];
		const node =
			table?.content?.[row === 0 ? 0 : ((row - 1) % 1_000) + 1]?.content?.[
				column
			];
		if (node) node.attrs = { ...node.attrs, suggest: suggested(change).block };
	}
	for (const { row, column, color } of block.cellFills ?? []) {
		const rowIndex = row === 0 ? 0 : ((row - 1) % 1_000) + 1;
		for (const [index, table] of nodes.entries()) {
			if (row !== 0 && index !== Math.floor((row - 1) / 1_000)) continue;
			const cell = table.content?.[rowIndex]?.content?.[column];
			if (cell) cell.attrs = { ...cell.attrs, cellFill: color };
		}
	}
	if (spans || block.columnWidths) {
		for (const [tableIndex, table] of nodes.entries()) {
			for (const [index, row] of (table.content ?? []).entries()) {
				const rowSpans = spans?.[index === 0 ? 0 : tableIndex * 1_000 + index];
				if (!row.content) continue;
				let covered = 0;
				for (const [column, cell] of row.content.entries()) {
					const span = rowSpans?.[column] ?? 1;
					const colwidth = Array.from(
						{ length: span },
						(_, i) => block.columnWidths?.[column + covered + i] ?? 0,
					);
					if (span > 1 || colwidth.some(Boolean))
						cell.attrs = {
							...cell.attrs,
							colspan: span,
							...(colwidth.some(Boolean) ? { colwidth } : {}),
						};
					covered += span - 1;
				}
				// Remove only padding, keeping the next actual cell.
				row.content.length -= covered;
			}
		}
	}
	return nodes;
}

function wordMarks(marks: OfficeWordMark[] = []) {
	const inline: NonNullable<OsRichTextNode["marks"]> = [];
	const style: Record<string, string> = {};
	for (const mark of marks) {
		if (mark.startsWith("size:")) style.fontSize = `${mark.slice(5)}px`;
		else if (mark.startsWith("font:"))
			style.fontFamily = lookFontCss(mark.slice(5));
		else if (mark.startsWith("color:")) style.color = mark.slice(6);
		else if (mark.startsWith("highlight:"))
			inline.push({ type: "highlight", attrs: { color: mark.slice(10) } });
		else inline.push({ type: mark });
	}
	if (Object.keys(style).length)
		inline.push({ type: "textStyle", attrs: style });
	return inline;
}

/** Word's tracked changes as suggestions by the people named in the file. */
function suggested(
	change: OfficeWordChange,
	linkMarks: NonNullable<OsRichTextNode["marks"]> = [],
) {
	const who = (kind: "insert" | "delete" | "format") => {
		const by = change[kind];
		return (
			by && {
				by: `word:${by.author}`,
				name: by.author,
				at: by.at ?? new Date(0).toISOString(),
			}
		);
	};
	const [insert, remove, format] = [
		who("insert"),
		who("delete"),
		who("format"),
	];
	return {
		marks: [
			...(insert ? [{ type: "suggestInsert", attrs: insert }] : []),
			...(remove ? [{ type: "suggestDelete", attrs: remove }] : []),
			...(format
				? [
						{
							type: "suggestFormat",
							attrs: {
								...format,
								was: JSON.stringify([
									...linkMarks,
									...wordMarks(change.format?.marks),
								]),
							},
						},
					]
				: []),
		],
		block: {
			...(insert ? { insert } : {}),
			...(remove ? { delete: remove } : {}),
			...(format
				? {
						format: {
							...format,
							was: {
								type: change.format?.level ? "heading" : "paragraph",
								attrs: change.format?.level
									? { level: Math.min(4, change.format.level) }
									: ({} as Record<string, number>),
							},
						},
					}
				: {}),
		},
	};
}

function documentNodes(block: OfficeDocumentBlock): OsRichTextNode[] {
	const nodes = blockNodes(block);
	if (block.type === "heading" || block.type === "paragraph") {
		const { align, caption } = block;
		const heading = block.type === "heading" ? block : undefined;
		const title = heading?.title;
		for (const node of nodes)
			if (node.type === block.type && (align || caption || heading))
				node.attrs = {
					...node.attrs,
					...(title ? { variant: "title" } : {}),
					...(heading?.beforeTwips === undefined
						? {}
						: { beforeTwips: heading.beforeTwips }),
					...(heading?.afterTwips === undefined
						? {}
						: { afterTwips: heading.afterTwips }),
					...(align ? { textAlign: align } : {}),
					...(caption && node.type === "paragraph" ? { caption } : {}),
				};
	}
	if (block.change) {
		const { block: suggest } = suggested(block.change);
		for (const node of nodes) {
			if (node.type === "pageBreak") continue;
			node.attrs = { ...node.attrs, suggest };
			if (node.type !== "table") break;
		}
	}
	if (block.type === "paragraph" && block.quote)
		return nodes.map((node) =>
			node.type === "paragraph"
				? { type: "blockquote", content: [node] }
				: node,
		);
	return nodes;
}

function blockNodes(block: OfficeDocumentBlock): OsRichTextNode[] {
	if (block.type === "table") return documentTable(block);
	if (block.type === "tableOfContents") return [{ type: "tableOfContents" }];
	const max = block.type === "heading" ? 2_000 : 20_000;
	if (!block.parts) {
		if (block.type === "paragraph" && (block.list || block.quote)) {
			// Word text is literal, including any inline Markdown punctuation.
			const text = block.list
				? block.text.slice(block.list.label.length + 1)
				: block.text;
			const inline = clip(text, max)
				.split("\n")
				.flatMap((line, index) => [
					...(index > 0 ? [{ type: "hardBreak" }] : []),
					...(line ? [{ type: "text", text: line }] : []),
				]);
			return [{ type: "paragraph", content: inline }];
		}
		return richTextFromBlocks([{ ...block, text: clip(block.text, max) }])
			.content;
	}
	return wordParagraphNodes(
		block.parts,
		max,
		block.type === "heading"
			? { type: "heading", attrs: { level: block.level } }
			: { type: "paragraph" },
	);
}

function wordParagraphNodes(
	parts: OfficeWordPart[],
	max: number,
	paragraph: OsRichTextNode,
): OsRichTextNode[] {
	const nodes: OsRichTextNode[] = [];
	let inline: OsRichTextNode[] = [];
	let remaining = max;
	const flush = () => {
		if (inline.length) {
			nodes.push({ ...paragraph, content: inline });
			inline = [];
		}
	};
	for (const part of parts) {
		if (part.type === "commentBoundary") {
			inline.push({
				type: "wordCommentBoundary",
				attrs: {
					id: part.id,
					...(part.review ? { review: { ...part.review } } : {}),
				},
			});
			continue;
		}
		const linkMarks =
			part.type === "text" && part.href
				? [{ type: "link", attrs: { href: part.href } }]
				: [];
		const change = suggested(part.change ?? {}, linkMarks);
		const marks = [
			// The editor puts link marks first when resolving tracked changes.
			...linkMarks,
			...wordMarks(part.type === "text" ? part.marks : undefined),
			...change.marks,
		];
		const marked = marks.length ? { marks } : {};
		if (part.type === "text") {
			const text = clip(
				part.field
					? writtenField({ name: part.text, kind: part.field })
					: part.text,
				remaining,
			);
			remaining -= text.length;
			for (const [index, line] of text.split("\n").entries()) {
				if (index > 0)
					inline.push({
						type: "hardBreak",
						...(change.marks.length ? { marks: change.marks } : {}),
					});
				if (line) inline.push({ type: "text", text: line, ...marked });
			}
		} else if (part.type === "pageBreak") {
			flush();
			nodes.push({
				type: "pageBreak",
				...(part.change ? { attrs: { suggest: change.block } } : {}),
			});
		} else if (part.type === "footnote") {
			inline.push({
				type: "footnoteReference",
				attrs: { text: part.text },
				...marked,
			});
		} else {
			const { width, height } = part.picture;
			const scale = Math.min(1, 624 / width, 864 / height);
			inline.push({
				type: "inlineImage",
				attrs: {
					...part.picture,
					width: Math.max(1, Math.round(width * scale)),
					height: Math.max(1, Math.round(height * scale)),
				},
				...marked,
			});
		}
	}
	flush();
	return nodes;
}

/**
 * Remove the Word range markers once they have been mapped through the same
 * paragraphs, table cells and inline objects as the editable copy.
 */
function copyWordComments(
	richText: Extract<OsOutputContent, { kind: "document" }>["richText"],
) {
	const starts = new Map<string, { at: number; review: WordCommentReview }>();
	const ranges = new Map<
		string,
		{ from: number; to: number; review: WordCommentReview }
	>();
	const lines: string[] = [];
	let offset = 0;
	const walk = (node: OsRichTextNode) => {
		if (!isPassageLine(node)) {
			node.content?.forEach(walk);
			return;
		}
		if (lines.length) offset++;
		let line = "";
		node.content = node.content?.filter((item) => {
			if (item.type !== "wordCommentBoundary") {
				line += item.text ?? "\uFFFC";
				return true;
			}
			const { id, review } = item.attrs as {
				id: string;
				review?: WordCommentReview;
			};
			if (review) {
				if (!starts.has(id))
					starts.set(id, { at: offset + line.length, review });
			} else {
				const start = starts.get(id);
				if (start && !ranges.has(id))
					ranges.set(id, {
						from: start.at,
						to: offset + line.length,
						review: start.review,
					});
				starts.delete(id);
			}
			return false;
		});
		lines.push(line);
		offset += line.length;
	};
	walk(richText);
	if (!ranges.size) return [];
	const original = lines.join("\n");
	const normalized = passageTextOf(
		normalizeOsDocumentInput({
			kind: "document",
			blocks: [],
			richText,
		}).richText,
	);
	const comments: ImportedWordComment[] = [];
	for (const { from, to, review } of ranges.values()) {
		const text = original.slice(from, to);
		if (!text.trim() || text.length > PASSAGE_MAX) continue;
		const range =
			normalized === original
				? { from, to }
				: findPassage(normalized, passageAt(original, from, to));
		if (range && normalized.slice(range.from, range.to) === text)
			comments.push({ ...review, start: range.from, text });
		if (comments.length === OS_OUTPUT_COMMENT_THREADS_MAX) break;
	}
	return comments;
}

/** A document with these paragraphs and tables of a Word file. */
export function wordCopyContent(
	content: Pick<
		Extract<OfficeFileContent, { kind: "document" }>,
		"wordAppearance"
	>,
	blocks: OfficeDocumentBlock[],
	importedWordComments?: ImportedWordComment[],
): Extract<OsOutputContent, { kind: "document" }> {
	const richText = {
		type: "doc" as const,
		content: [] as OsRichTextNode[],
	};
	const lists: {
		id: string;
		level: number;
		next?: number;
		items: OsRichTextNode[];
	}[] = [];
	for (const block of blocks) {
		const remaining = OS_DOCUMENT_MAX_BLOCKS - richText.content.length;
		const list = block.type === "paragraph" ? block.list : undefined;
		const nodes = documentNodes(block);
		if (list) {
			const { id, level, number } = list;
			while (lists.length && lists.at(-1)!.level > level) lists.pop();
			let active = lists.at(-1);
			if (
				!active ||
				active.level !== level ||
				active.id !== id ||
				active.next !== number ||
				active.items.length >= 200
			) {
				if (active?.level === level) lists.pop();
				// Exports can assign a different Word numbering ID to a sub-list.
				// Its level, rather than that ID, determines where it nests.
				const parent = lists.at(-1)?.items.at(-1)?.content;
				if (!parent && remaining <= 0) break;
				active = { id, level, next: number, items: [] };
				lists.push(active);
				(parent ?? richText.content).push({
					type: number === undefined ? "bulletList" : "orderedList",
					...(number === undefined ? {} : { attrs: { start: number } }),
					content: active.items,
				});
			}
			active.items.push({ type: "listItem", content: nodes });
			active.next = number === undefined ? undefined : number + 1;
		} else {
			if (remaining <= 0) break;
			lists.length = 0;
			richText.content.push(...nodes.slice(0, remaining));
		}
	}
	const comments = copyWordComments(richText);
	importedWordComments?.push(...comments);
	return {
		kind: "document",
		includeTitleInWordExport: false,
		...(content.wordAppearance
			? {
					appearance: {
						typeface: "sans" as const,
						wide: false,
						...content.wordAppearance,
					},
				}
			: {}),
		blocks: blocksFromRichText(richText),
		richText,
	};
}

/**
 * Convert an Office upload into the native Output content accepted by create.
 * `trackedWordCopy` does it for a Word file with tracked changes.
 */
export function editableCopyContent(
	content: OfficeFileContent,
	importedWordComments?: ImportedWordComment[],
): OsOutputContent {
	if (content.kind === "sheet") {
		const used = new Set<string>();
		const sheets: OsWorkbookSheet[] = content.sheets.map((sheet, index) => {
			const rows = sheet.rows.slice(0, OS_SHEET_MAX_ROWS);
			const pictures = sheet.pictures ?? [];
			const spans = new Map<string, { span: number; rowSpan?: number }>();
			let spanWidth = 0;
			for (const { row, column, span, rowSpan } of sheet.columnSpans ?? []) {
				if (
					row + (rowSpan ?? 1) > rows.length ||
					column + span > OS_SHEET_MAX_COLUMNS
				)
					continue;
				spans.set(`${row}:${column}`, { span, rowSpan });
				spanWidth = Math.max(spanWidth, column + span);
			}
			const width = Math.min(
				OS_SHEET_MAX_COLUMNS,
				Math.max(
					1,
					spanWidth,
					...pictures.map(({ column }) => column + 1),
					...(sheet.comments ?? []).map(({ column }) => column + 1),
					...Object.keys(sheet.columnWidths ?? {}).map(
						(key) => Number(key) + 1,
					),
					...(sheet.filter?.columns ?? []).map((column) => column + 1),
					...(sheet.hiddenColumns ?? []).map((column) => column + 1),
					rows.reduce((max, row) => Math.max(max, row.length), 0),
				),
			);
			const formulas = new Map(
				sheet.formulas.map((entry) => [
					`${entry.row}:${entry.column}`,
					entry.formula,
				]),
			);
			const links = new Map(
				sheet.links?.map(({ row, column, target }) => [
					`${row}:${column}`,
					target,
				]),
			);
			const formats = new Map(
				sheet.cellFormats?.map(({ row, column, format }) => [
					`${row}:${column}`,
					format,
				]),
			);
			return {
				id: `sheet-${index + 1}`,
				name: uniqueSheetName(sheet.name, used, index),
				...(sheet.hidden ? { hidden: sheet.hidden } : {}),
				...(sheet.hiddenRows ? { hiddenRows: sheet.hiddenRows } : {}),
				...(sheet.hiddenColumns ? { hiddenColumns: sheet.hiddenColumns } : {}),
				columns: Array.from({ length: width }, (_, column) => ({
					id: `column-${column + 1}`,
					label: spreadsheetColumnLabel(column),
					gridLabel: true,
					width:
						sheet.columnWidths?.[column] ?? sheet.defaultColumnWidth ?? 120,
				})),
				...(pictures.length ? { pictures } : {}),
				rows: [
					...rows.map((row, rowIndex) =>
						Array.from({ length: width }, (_, column) => {
							const address = `${rowIndex}:${column}`;
							const cell = workbookCell(
								row[column] ?? null,
								formulas.get(address),
								formats.get(address),
							);
							const link = links.get(address);
							if (link !== undefined) cell.link = link;
							const span = spans.get(address);
							if (span && span.span > 1) cell.exportColumnSpan = span.span;
							if (span?.rowSpan !== undefined)
								cell.exportRowSpan = span.rowSpan;
							return cell;
						}),
					),
					...Array.from(
						{
							length: Math.max(
								0,
								...pictures.map(({ row }) => row + 1 - rows.length),
							),
						},
						() => [],
					),
				],
				...(sheet.colorRules
					? {
							colorRules: sheet.colorRules.map((rule, ruleIndex) => ({
								...rule,
								id: `rule-${ruleIndex + 1}`,
							})),
						}
					: {}),
				...(sheet.charts?.length
					? {
							charts: sheet.charts.map((chart, chartIndex) => ({
								...chart,
								id: `chart-${chartIndex + 1}`,
							})),
						}
					: {}),
				...(sheet.choiceLists?.length
					? { choiceLists: sheet.choiceLists }
					: {}),
				frozenRows: Math.min(sheet.frozenRows ?? 0, OS_SHEET_MAX_ROWS),
				frozenColumns: Math.min(sheet.frozenColumns ?? 0, OS_SHEET_MAX_COLUMNS),
				...(sheet.rowHeights ? { rowHeights: sheet.rowHeights } : {}),
				...(sheet.filter ? { filter: sheet.filter } : {}),
			};
		});
		const active = sheets.find((sheet) => !sheet.hidden);
		if (!active)
			throw new Error(
				"The Excel file has no visible sheet within the copy limits.",
			);
		return projectWorkbook({ activeSheetId: active.id, sheets });
	}
	if (content.kind === "document") {
		if (content.wordRevisions)
			throw new Error("This file has tracked changes to keep or decide on.");
		return wordCopyContent(content, content.blocks, importedWordComments);
	}
	const outline = {
		kind: "presentation" as const,
		slides: content.slides.slice(0, OS_DECK_MAX_SLIDES).map((slide, index) => ({
			title: clip(slide.title || `Slide ${index + 1}`, 300),
			bullets: slide.text
				.slice(0, 30 - (slide.linkedText?.length ?? 0))
				.map((line) => clip(line, 2_000)),
			...(slide.notes
				? { notes: clip(slide.notes, OS_SLIDE_MAX_TEXT_CHARS) }
				: {}),
			...(slide.skipped ? { skipped: true } : {}),
		})),
	};
	const deck = deckFromProjection(outline);
	deck.theme = content.slideBrand?.theme;
	deck.logo = content.slideBrand?.logo;
	for (const [index, slide] of deck.slides.entries()) {
		slide.name = clip(slide.name, 200);
		const {
			background,
			titleLink,
			titleText,
			linkedText = [],
			pictures = [],
			tables = [],
			charts = [],
			elements,
		} = content.slides[index]!;
		if (background) {
			slide.background = background;
			slide.backgroundOverride = true;
			const color = getContrastColor(background);
			for (const element of slide.elements) element.style.color = color;
		} else if (deck.theme?.background) slide.background = deck.theme.background;
		if (elements) {
			slide.layout = "blank";
			slide.elements = elements;
			continue;
		}
		const visuals = [...charts, ...pictures];
		if (titleLink) slide.elements[0]!.link = titleLink;
		if (titleText) slide.elements[0]!.text = titleText;
		const body = slide.elements.find((element) => element.type === "bullet");
		const bodyWidth = visuals.length ? 520 : 1008;
		const bodyHeight = tables.length ? 180 : 360;
		const lines = (text: string) =>
			slideTextWithoutLinks(text)
				.split("\n")
				.reduce(
					(total, line) =>
						total + Math.max(1, Math.ceil(line.length / (bodyWidth / 14))),
					0,
				);
		const boxes = linkedText.map(({ text, link }) => ({
			text: clip(text, 2_000),
			link,
		}));
		const linkedLines = boxes.reduce(
			(total, box) => total + lines(box.text),
			0,
		);
		const minimumBoxHeight = 4;
		const rowHeight = Math.min(
			36,
			(bodyHeight - minimumBoxHeight * (boxes.length + Number(!!body))) /
				(linkedLines + (body ? lines(body.text ?? "") : 0) || 1),
		);
		let y = 190;
		for (const [boxIndex, box] of boxes.entries()) {
			const height = minimumBoxHeight + lines(box.text) * rowHeight;
			slide.elements.push({
				id: `${slide.id}-link-${boxIndex + 1}`,
				type: box.text ? "text" : "shape",
				x: 96,
				y,
				width: bodyWidth,
				height,
				text: box.text || undefined,
				link: box.link,
				style: {
					fontSize: Math.max(8, Math.min(28, rowHeight * 0.75)),
					color: slide.elements[0]?.style.color,
					...(!box.text ? { borderColor: "#737373", borderWidth: 1 } : {}),
				},
			});
			y += height;
		}
		if (body) {
			body.width = bodyWidth;
			body.y = y;
			body.height = 190 + bodyHeight - y;
			if (boxes.length)
				body.style.fontSize = Math.max(8, Math.min(28, rowHeight * 0.65));
		}
		if (tables.length) {
			const top = body || boxes.length ? 190 + bodyHeight + 16 : 180;
			const columns = Math.ceil(Math.sqrt(tables.length));
			const rows = Math.ceil(tables.length / columns);
			const cellWidth = (visuals.length ? 560 : 1056) / columns;
			const cellHeight = (600 - top) / rows;
			for (const [tableIndex, rows] of tables.entries()) {
				slide.elements.push({
					id: `${slide.id}-table-${tableIndex + 1}`,
					type: "table",
					x: 72 + (tableIndex % columns) * cellWidth,
					y: top + Math.floor(tableIndex / columns) * cellHeight,
					width: cellWidth - (columns > 1 ? 12 : 0),
					height: Math.min(rows.length * 36, cellHeight * 0.9),
					props: { rows },
					style: {},
				});
			}
		}
		if (!visuals.length) continue;
		const left = body || boxes.length || tables.length ? 648 : 72;
		const areaWidth = 1128 - left;
		const columns = Math.ceil(Math.sqrt(visuals.length));
		const rows = Math.ceil(visuals.length / columns);
		const cellWidth = areaWidth / columns;
		const cellHeight = 420 / rows;
		for (const [visualIndex, visual] of visuals.entries()) {
			const scale = Math.min(
				1,
				(cellWidth - 8) / ("src" in visual ? visual.width : 960),
				(cellHeight - 8) / ("src" in visual ? visual.height : 500),
			);
			const width = Math.max(1, ("src" in visual ? visual.width : 960) * scale);
			const height = Math.max(
				1,
				("src" in visual ? visual.height : 500) * scale,
			);
			slide.elements.push({
				id: `${slide.id}-visual-${visualIndex + 1}`,
				...("src" in visual
					? {
							type: "image" as const,
							src: visual.src,
							text: visual.alt,
							link: visual.link,
						}
					: { type: "chart" as const, props: { chart: visual } }),
				x: left + (visualIndex % columns) * cellWidth + (cellWidth - width) / 2,
				y:
					180 +
					Math.floor(visualIndex / columns) * cellHeight +
					(cellHeight - height) / 2,
				width,
				height,
				style: { fit: "contain" },
			});
		}
	}
	return { ...outline, deck };
}
