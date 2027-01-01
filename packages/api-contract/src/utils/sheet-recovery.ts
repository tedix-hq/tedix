import type { SheetContent } from "../schemas/os-output-content";
import type {
	OsSheetCell,
	OsWorkbookCell,
	SheetHistoryRange,
} from "../schemas/os-output-workbook";
import { columnName } from "@tedix/api-contract/utils/os-workbook-pivot";
import {
	allowsSheetInput,
	choicesAt,
} from "@tedix/api-contract/utils/sheet-choice-lists";
import {
	evaluateLiteralWorkbook,
	isFormulaCell,
	literalCellValue,
	projectWorkbook,
} from "@tedix/api-contract/utils/workbook-literals";

export class SheetRecoveryError extends Error {}

/** Recover the saved value as a literal, retaining the current cell's styling. */
export function recoveredSheetCell(
	previous: OsWorkbookCell | null | undefined,
	value: OsSheetCell,
): OsWorkbookCell {
	const cell = { ...previous, value, input: String(value ?? "") };
	if (!cell.input) delete cell.source;
	delete cell.formulaLink;
	delete cell.valueFormat;
	if (
		typeof value === "string" &&
		(isFormulaCell(cell) || literalCellValue(cell) !== value)
	)
		cell.format = { ...cell.format, numberFormat: "text" };
	else if (typeof value !== "string" && cell.format?.numberFormat === "text")
		cell.format = { ...cell.format, numberFormat: "automatic" };
	return cell;
}

export function planSheetRangeRecovery(
	current: SheetContent,
	saved: SheetContent,
	{ sheetId, rowStart, rowEnd, columnStart, columnEnd }: SheetHistoryRange,
) {
	const target = current.workbook.sheets.find(({ id }) => id === sheetId);
	const source = saved.workbook.sheets.find(({ id }) => id === sheetId);
	if (!target || target.pivot || columnEnd >= target.columns.length)
		throw new SheetRecoveryError("This range is outside the editable sheet.");
	if (!source)
		throw new SheetRecoveryError("This tab did not exist in that version.");

	const changes: {
		row: number;
		column: number;
		currentInput: string;
		currentValue: OsSheetCell;
		restoredValue: OsSheetCell;
		cell: OsWorkbookCell;
	}[] = [];
	for (let row = rowStart; row <= rowEnd; row++) {
		for (let column = columnStart; column <= columnEnd; column++) {
			const previous = target.rows[row]?.[column];
			const earlier = source.rows[row]?.[column];
			const currentInput = previous?.input ?? "";
			const currentValue = previous?.value ?? null;
			const restoredValue = earlier?.value ?? null;
			if (
				currentInput === (earlier?.input ?? "") &&
				currentValue === restoredValue &&
				Boolean(previous && isFormulaCell(previous)) ===
					Boolean(earlier && isFormulaCell(earlier))
			)
				continue;
			const cell = recoveredSheetCell(previous, restoredValue);
			if (
				currentInput === cell.input &&
				currentValue === restoredValue &&
				(!previous || !isFormulaCell(previous))
			)
				continue;
			const choices = choicesAt(target, row, column);
			if (
				(cell.input !== currentInput &&
					!allowsSheetInput(target, row, column, cell.input)) ||
				(choices?.includes(cell.input) && cell.input !== restoredValue)
			)
				throw new SheetRecoveryError(
					`The saved value is no longer allowed in ${columnName(column)}${row + 1}.`,
				);
			changes.push({
				row,
				column,
				currentInput,
				currentValue,
				restoredValue,
				cell,
			});
		}
	}
	return {
		cells: changes.map(({ cell: _cell, ...preview }) => preview),
		async apply() {
			if (!changes.length) return current;
			const rows = target.rows.map((row) => [...row]);
			for (const { row, column, cell } of changes) {
				while (rows.length <= row) rows.push([]);
				const line = rows[row]!;
				while (line.length <= column) line.push(null);
				line[column] = cell;
			}
			const workbook = {
				...current.workbook,
				sheets: current.workbook.sheets.map((sheet) =>
					sheet === target ? { ...sheet, rows } : sheet,
				),
			};
			const evaluated =
				evaluateLiteralWorkbook(workbook) ??
				(
					await import("@tedix/api-contract/utils/workbook-formulas")
				).evaluateWorkbook(workbook);
			return { ...current, ...projectWorkbook(evaluated) };
		},
	};
}
