import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type {
	OsWorkbookCell,
	OsWorkbookChart,
	OsWorkbookSheet,
	OsWorkbookColorRule,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { workbookColumnHeaders } from "@tedix/api-contract/utils/workbook-column-labels";

export type SheetContent = Extract<OsOutputContent, { kind: "sheet" }>;

/** A1-style column name for a zero-based column index. */
export function columnName(index: number): string {
	let name = "";
	let cursor = index;
	while (cursor >= 0) {
		name = String.fromCharCode(65 + (cursor % 26)) + name;
		cursor = Math.floor(cursor / 26) - 1;
	}
	return name;
}

/**
 * Excel refuses `[]:*?/\` in a sheet name, caps it at 31 characters, and
 * refuses an empty one.
 */
export function sheetName(raw: string, fallback: string): string {
	const cleaned = raw
		.replace(/[[\]:*?/\\]/g, " ")
		.trim()
		.slice(0, 31);
	return cleaned.length > 0 ? cleaned : fallback;
}

export interface NormalizedSheet {
	name: string;
	columns: Array<
		Pick<
			OsWorkbookSheet["columns"][number],
			"label" | "width" | "dateValidation"
		>
	>;
	headers: Array<string | null>;
	rows: Array<Array<OsWorkbookCell | null>>;
	frozenRows: number;
	frozenColumns: number;
	charts: OsWorkbookChart[];
	pictures?: OsWorkbookSheet["pictures"];
	rowHeights?: OsWorkbookSheet["rowHeights"];
	hidden?: OsWorkbookSheet["hidden"];
	hiddenRows?: OsWorkbookSheet["hiddenRows"];
	hiddenColumns?: OsWorkbookSheet["hiddenColumns"];
	filter?: OsWorkbookSheet["filter"];
	colorRules: OsWorkbookColorRule[];
	choiceLists?: OsWorkbookSheet["choiceLists"];
}

/**
 * Collapse both shapes of the sheet model onto one. A workbook body is
 * authoritative when present — it is the one that carries formulas, formats
 * and the other sheets; `columns`/`rows` only mirror the active sheet.
 */
export function normalizeSheets(content: SheetContent): NormalizedSheet[] {
	if (content.workbook && content.workbook.sheets.length > 0) {
		return content.workbook.sheets.map((sheet, index) => ({
			name: sheetName(sheet.name, `Sheet${index + 1}`),
			columns: Array.from(
				{
					length: Math.max(
						sheet.columns.length,
						...(sheet.hiddenColumns ?? []).map((index) => index + 1),
					),
				},
				(_, index) => ({
					label: sheet.columns[index]?.label ?? columnName(index),
					width: sheet.columns[index]?.width ?? 120,
					dateValidation: sheet.columns[index]?.dateValidation,
				}),
			),
			headers: workbookColumnHeaders(sheet.columns),
			rows: sheet.rows,
			frozenRows: sheet.frozenRows ?? 0,
			frozenColumns: sheet.frozenColumns ?? 0,
			charts: sheet.charts ?? [],
			pictures: sheet.pictures,
			rowHeights: sheet.rowHeights,
			hidden: sheet.hidden,
			hiddenRows: sheet.hiddenRows,
			hiddenColumns: sheet.hiddenColumns,
			filter: sheet.filter,
			colorRules: sheet.colorRules ?? [],
			choiceLists: sheet.choiceLists,
		}));
	}
	return [
		{
			name: "Sheet1",
			columns: content.columns.map((label) => ({ label, width: 120 })),
			headers: content.columns,
			// The flat model has no formula concept: every value is a literal,
			// so a leading `=` stays text rather than becoming a formula the
			// author never wrote.
			rows: content.rows.map((row) =>
				row.map((value) => ({ input: "", value })),
			),
			frozenRows: 0,
			frozenColumns: 0,
			charts: [],
			colorRules: [],
		},
	];
}
