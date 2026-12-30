import {
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import { OsDocumentBlockSchema } from "@tedix/api-contract/schemas/os-output-document";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsDocumentBlock } from "@tedix/api-contract/schemas/os-output-document";
import {
	MAX_PATCH_OPS,
	nonNegativeInt,
	type OutputsApi,
} from "@/components/outputs-webmcp-helpers";
import { optionalString } from "@tedix/worker-kit/text";

export const MAX_SHEET_COLUMNS = OS_SHEET_MAX_COLUMNS;
export const MAX_SHEET_ROWS = OS_SHEET_MAX_ROWS;
export const MAX_SHEET_RANGE_ROWS = 200;
const SHEET_PREVIEW_ROWS = 50;

type PatchDocumentInput = NonNullable<
	Parameters<OutputsApi["patchDocument"]>[0]
>;
type DocumentPatchOp = NonNullable<PatchDocumentInput["ops"]>[number];
type SetSheetRangeInput = NonNullable<
	Parameters<OutputsApi["setSheetRange"]>[0]
>;
type SheetCell = SetSheetRangeInput["cells"][number][number];

/** Project the stable document block vocabulary to editable markdown. */
export function documentBlocksToMarkdown(
	blocks: readonly OsDocumentBlock[],
): string {
	return blocks
		.map((block) => {
			switch (block.type) {
				case "heading":
					return `${"#".repeat(block.level)} ${block.text}`;
				case "paragraph":
					return block.text;
				case "list":
					return block.items
						.map((item, index) =>
							block.ordered ? `${index + 1}. ${item}` : `- ${item}`,
						)
						.join("\n");
				case "code":
					return `\`\`\`${block.language ?? ""}\n${block.text}\n\`\`\``;
				case "table":
					return [block.headers, ...block.rows]
						.map(
							(row, i) =>
								`| ${row
									.map((cell) =>
										cell
											.replace(/\\/g, "\\\\")
											.replace(/\|/g, "\\|")
											.replace(/\r\n|[\r\n]/g, "<br>"),
									)
									.join(" | ")} |` +
								(i === 0
									? `\n| ${block.headers.map(() => "---").join(" | ")} |`
									: ""),
						)
						.join("\n");
				case "checklist":
					return block.items
						.map((item) => `- [${item.checked ? "x" : " "}] ${item.text}`)
						.join("\n");
				case "workspaceFile":
					return "[Workspace file]";
				case "divider":
					return "---";
				case "tableOfContents":
					return "[TOC]";
				case "callout":
					return `> ${block.text}`;
				case "toggle":
					return `### ${block.summary}\n\n${block.text}`;
				case "quote":
					return block.text
						.split("\n")
						.map((line) => `> ${line}`)
						.join("\n");
			}
		})
		.join("\n\n");
}

/**
 * Convert patch_document's simplified block shape ({ kind, text/items, … })
 * into a real OsDocumentBlock, applying the document block size limits.
 * Structural blocks use the canonical schema.
 */
function simplifiedBlockToDocumentBlock(
	value: unknown,
): OsDocumentBlock | null {
	if (typeof value !== "object" || value === null) return null;
	const block = value as Record<string, unknown>;
	const text = typeof block["text"] === "string" ? block["text"] : "";
	switch (block["kind"]) {
		case "heading": {
			if (text.trim() === "") return null;
			const rawLevel =
				typeof block["level"] === "number" ? Math.trunc(block["level"]) : 2;
			return {
				type: "heading",
				level: Math.min(Math.max(rawLevel, 1), 4),
				text: text.trim().slice(0, 2_000),
			};
		}
		case "paragraph":
			if (text === "") return null;
			return { type: "paragraph", text: text.slice(0, 20_000) };
		case "list": {
			const items = Array.isArray(block["items"])
				? block["items"].filter(
						(item): item is string => typeof item === "string",
					)
				: [];
			if (items.length === 0) return null;
			return {
				type: "list",
				ordered: block["ordered"] === true,
				items: items.slice(0, 200).map((item) => item.trim().slice(0, 2_000)),
			};
		}
		case "code": {
			const language = optionalString(block["language"]);
			return {
				type: "code",
				...(language ? { language: language.slice(0, 60) } : {}),
				text: text.slice(0, 40_000),
			};
		}
		case "quote":
			if (text === "") return null;
			return { type: "quote", text: text.slice(0, 20_000) };
		default: {
			const parsed = OsDocumentBlockSchema.safeParse({
				...block,
				type: block["kind"],
			});
			return parsed.success ? parsed.data : null;
		}
	}
}

/** Parse patch_document's ops into real contract ops; string on failure. */
export function parseDocumentOps(value: unknown): DocumentPatchOp[] | string {
	if (!Array.isArray(value) || value.length === 0) {
		return "ops is required: a non-empty array of insert/replace/delete block operations";
	}
	if (value.length > MAX_PATCH_OPS) {
		return `ops has ${value.length} operations — apply at most ${MAX_PATCH_OPS} per call`;
	}
	const ops: DocumentPatchOp[] = [];
	for (const [opIndex, raw] of value.entries()) {
		if (typeof raw !== "object" || raw === null) {
			return `ops[${opIndex}] must be an object with an \`op\` field`;
		}
		const entry = raw as Record<string, unknown>;
		const index = nonNegativeInt(entry["index"]);
		if (index === null) {
			return `ops[${opIndex}].index must be a non-negative integer block index`;
		}
		const op = entry["op"];
		if (op === "delete") {
			ops.push({ op, index });
			continue;
		}
		if (op === "insert" || op === "replace") {
			const block = simplifiedBlockToDocumentBlock(entry["block"]);
			if (!block) {
				return `ops[${opIndex}].block must be a simplified block — { kind: "heading"|"paragraph"|"list"|"code"|"quote" } with its text (or items for a list)`;
			}
			ops.push({ op, index, block });
			continue;
		}
		return `ops[${opIndex}].op must be "insert", "replace", or "delete"`;
	}
	return ops;
}

/** Validate set_sheet_range's rectangle client-side; string on failure. */
export function parseSheetCells(value: unknown): SheetCell[][] | string {
	if (!Array.isArray(value) || value.length === 0) {
		return "cells is required: a non-empty 2-D array — rows of string|number|boolean|null cells";
	}
	if (value.length > MAX_SHEET_RANGE_ROWS) {
		return `cells has ${value.length} rows — write at most ${MAX_SHEET_RANGE_ROWS} rows per call (split larger writes; the sheet itself caps at ${MAX_SHEET_ROWS} rows)`;
	}
	const cells: SheetCell[][] = [];
	for (const [rowIndex, row] of value.entries()) {
		if (!Array.isArray(row) || row.length === 0) {
			return `cells[${rowIndex}] must be a non-empty array of cells`;
		}
		if (row.length > MAX_SHEET_COLUMNS) {
			return `cells[${rowIndex}] has ${row.length} cells — a sheet holds at most ${MAX_SHEET_COLUMNS} columns`;
		}
		const parsed: SheetCell[] = [];
		for (const [cellIndex, cell] of row.entries()) {
			if (
				cell === null ||
				typeof cell === "number" ||
				typeof cell === "boolean"
			) {
				parsed.push(cell);
				continue;
			}
			if (typeof cell === "string") {
				if (cell.length > 4_000) {
					return `cells[${rowIndex}][${cellIndex}] is longer than the 4000-character cell cap`;
				}
				parsed.push(cell);
				continue;
			}
			return `cells[${rowIndex}][${cellIndex}] must be a string, number, boolean, or null`;
		}
		cells.push(parsed);
	}
	return cells;
}

/**
 * The agent-editable projection of one output's current revision body.
 * Presentations and sheets are projected with the indexes/coordinates the
 * patch verbs address (slide `index`; zero-based row/column origins), and a
 * sheet's rows are bounded to a preview so a large grid cannot flood a turn.
 */
export function contentProjection(
	content: OsOutputContent,
): Record<string, unknown> {
	switch (content.kind) {
		case "document":
			return { contentMarkdown: documentBlocksToMarkdown(content.blocks) };
		case "presentation":
			return {
				slideCount: content.slides.length,
				slides: content.slides.map((slide, index) => ({
					index,
					title: slide.title,
					bullets: slide.bullets,
					...(slide.notes !== undefined ? { notes: slide.notes } : {}),
					...(slide.skipped ? { skipped: true } : {}),
				})),
			};
		case "sheet":
			return {
				columns: content.columns,
				rowCount: content.rows.length,
				rows: content.rows.slice(0, SHEET_PREVIEW_ROWS),
				...(content.rows.length > SHEET_PREVIEW_ROWS
					? { rowsTruncated: true }
					: {}),
			};
		default:
			return { content };
	}
}

const BLOCK_PARAMETER_DESCRIPTIONS: Record<string, string> = {
	kind: "Block kind selected from the declared constants, for example paragraph or heading.",
	level: "Heading depth from 1 to 4; for example 2 for a section heading.",
	text: "Block or checklist text, for example Supplier replied.",
	language:
		"Optional code language, for example typescript for a TypeScript code block.",
	ordered: "true creates a numbered list; false creates bullet points.",
	items:
		"List entries in display order; checklist entries contain text and checked.",
	headers: "Table column headings in order, for example [Supplier, Status].",
	rows: "Table body rows, each containing cells in header order.",
	align: "Optional column alignments from the item enum, one per column.",
	widths: "Optional column widths in pixels, one per column.",
	summary: "Visible details heading, for example Supporting notes.",
	checked: "true marks a checklist entry complete; false leaves it open.",
	workspaceId: "UUID of the workspace that owns the referenced file.",
	resourceId: "UUID of the workspace file resource to reference.",
};

export function describeBlockParameters(node: Record<string, unknown>): void {
	for (const [key, value] of Object.entries(node.properties ?? {})) {
		const property = value as Record<string, unknown>;
		property.description = BLOCK_PARAMETER_DESCRIPTIONS[key];
	}
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) {
			for (const entry of value) {
				if (entry && typeof entry === "object") describeBlockParameters(entry);
			}
		} else if (value && typeof value === "object") {
			describeBlockParameters(value as Record<string, unknown>);
		}
	}
}
