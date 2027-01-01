import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsWorkbookChoiceEdit } from "../schemas/os-output-workbook";
import type { SheetCellSource } from "../schemas/os-sheet-source";
import {
	allowsSheetInput,
	choicesAt,
	editChoiceLists,
	SheetChoiceInputError,
} from "@tedix/api-contract/utils/sheet-choice-lists";
import { dateFormulaFormat } from "@tedix/api-contract/utils/workbook-date-formulas";

type Cell = SheetContent["rows"][number][number];

/**
 * Write a rectangle of cells into a sheet body at (startRow, startColumn),
 * growing rows as needed. The active workbook sheet, when there is one, gets
 * the same cells and keeps each cell's format; a date formula in a cell without
 * a number format gets a date format. Callers check the rectangle
 * fits the sheet's columns and row cap first; validate the result with
 * `OsOutputContentSchema`.
 */
export function applySheetRange(
	content: SheetContent,
	startRow: number,
	startColumn: number,
	cells: readonly (readonly Cell[])[],
	choiceList?: OsWorkbookChoiceEdit,
	source?: SheetCellSource | null,
) {
	const columnCount = content.columns.length;
	const endRow = cells.length ? startRow + cells.length : 0;
	const rows = content.rows.map((row) => [...row]);
	while (rows.length < endRow) {
		rows.push(Array.from({ length: columnCount }, () => null));
	}
	for (const [rowOffset, sourceRow] of cells.entries()) {
		const target = rows[startRow + rowOffset]!;
		while (target.length < startColumn) target.push(null);
		for (const [columnOffset, cell] of sourceRow.entries()) {
			target[startColumn + columnOffset] = cell;
		}
	}
	const workbook = {
		...content.workbook,
		sheets: content.workbook.sheets.map((sheet) => {
			if (sheet.id !== content.workbook.activeSheetId) return sheet;
			const next = { ...sheet };
			if (choiceList) {
				next.choiceLists = editChoiceLists(sheet.choiceLists ?? [], choiceList);
				if (!next.choiceLists.length) delete next.choiceLists;
			}
			const richRows = sheet.rows.map((row) => [...row]);
			while (richRows.length < endRow) {
				richRows.push(
					Array.from({ length: sheet.columns.length }, () => ({
						input: "",
						value: null,
					})),
				);
			}
			for (const [rowOffset, sourceRow] of cells.entries()) {
				const target = richRows[startRow + rowOffset]!;
				while (target.length < startColumn) {
					target.push({ input: "", value: null });
				}
				for (const [columnOffset, cell] of sourceRow.entries()) {
					const index = startColumn + columnOffset;
					const previous = target[index];
					const input = cell === null ? "" : String(cell);
					if (
						input !== previous?.input &&
						!allowsSheetInput(next, startRow + rowOffset, index, input)
					)
						throw new SheetChoiceInputError();
					const value = choicesAt(next, startRow + rowOffset, index)?.includes(
						input,
					)
						? input
						: cell;
					const numberFormat = previous?.format?.numberFormat
						? undefined
						: dateFormulaFormat(input);
					const format = numberFormat
						? { ...previous?.format, numberFormat }
						: previous?.format;
					rows[startRow + rowOffset]![index] = value;
					target[index] = {
						input,
						value,
						...(format ? { format } : {}),
						...(input && previous?.source ? { source: previous.source } : {}),
					};
				}
			}
			if (source !== undefined) {
				const cell = richRows[startRow]?.[startColumn];
				if (!cell || (source !== null && typeof cell.value !== "number"))
					throw new SheetSourceEditError();
				const updated = { ...cell };
				if (source) updated.source = source;
				else delete updated.source;
				richRows[startRow]![startColumn] = updated;
			}
			return { ...next, rows: richRows };
		}),
	};
	return {
		kind: "sheet" as const,
		columns: content.columns,
		rows,
		workbook,
	};
}

export class SheetSourceEditError extends Error {
	constructor() {
		super("Set a source on an existing numeric cell.");
	}
}
