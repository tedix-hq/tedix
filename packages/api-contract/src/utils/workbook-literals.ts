import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import type {
	OsSheetCell,
	OsWorkbook,
	OsWorkbookCell,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { workbookDateInputSerial } from "@tedix/api-contract/utils/workbook-number-format";

export function isFormulaCell(cell: OsWorkbookCell): boolean {
	return cell.input.startsWith("=") && cell.format?.numberFormat !== "text";
}

/** The value of a cell that holds no formula. */
export function literalCellValue({
	input,
	format,
}: OsWorkbookCell): OsSheetCell {
	if (format?.numberFormat === "text") return input;
	const serial = workbookDateInputSerial(input, format);
	if (serial !== undefined) return serial;
	const trimmed = input.trim();
	if (!trimmed) return null;
	if (trimmed.toLowerCase() === "true") return true;
	if (trimmed.toLowerCase() === "false") return false;
	const numeric = Number(trimmed);
	return Number.isFinite(numeric) ? numeric : input;
}

/**
 * A copy of the workbook with its values filled in, without the formula
 * library. Null when a formula or a pivot table needs that library.
 */
export function evaluateLiteralWorkbook(
	workbook: OsWorkbook,
): OsWorkbook | null {
	if (
		workbook.sheets.some(
			(sheet) =>
				sheet.pivot ||
				sheet.rows.some((row) =>
					row.some((cell) => cell && isFormulaCell(cell)),
				),
		)
	)
		return null;
	const copy = structuredClone(workbook);
	for (const { rows } of copy.sheets)
		for (const row of rows)
			for (const cell of row) if (cell) cell.value = literalCellValue(cell);
	return copy;
}

export function activeWorkbookSheet(workbook: OsWorkbook): OsWorkbookSheet {
	return (
		workbook.sheets.find((sheet) => sheet.id === workbook.activeSheetId) ??
		workbook.sheets[0]!
	);
}

export function projectWorkbook(workbook: OsWorkbook): SheetContent {
	const active = activeWorkbookSheet(workbook);
	return {
		kind: "sheet",
		columns: active.columns.map((column) => column.label),
		rows: active.rows.map((row) =>
			active.columns.map((_, index) => row[index]?.value ?? null),
		),
		workbook,
	};
}
