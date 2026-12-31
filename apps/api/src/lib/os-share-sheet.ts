import type { OsWorkbook } from "@tedix/api-contract/schemas/os-output-workbook";
import { parseWorkbookRange } from "@tedix/api-contract/utils/os-workbook-pivot";
import { invisibleRows } from "@tedix/api-contract/utils/workbook-filter";
import {
	isFormulaCell,
	projectWorkbook,
} from "@tedix/api-contract/utils/workbook-literals";
import {
	workbookCellLink,
	writtenLinkAddress,
} from "@tedix/api-contract/utils/workbook-links";

export function sharedSheetContent(workbook: OsWorkbook) {
	const visibility = workbook.sheets.map((sheet) => ({
		sheet,
		rows: invisibleRows(sheet),
		columns: new Set(sheet.hiddenColumns),
	}));
	if (
		!visibility.some(
			({ sheet, rows, columns }) => sheet.hidden || rows.size || columns.size,
		)
	)
		return projectWorkbook(workbook);

	const sheets = visibility
		.filter(({ sheet }) => !sheet.hidden)
		.map(({ sheet, rows, columns }) => ({
			id: sheet.id,
			name: sheet.name,
			frozenRows: sheet.frozenRows,
			frozenColumns: sheet.frozenColumns,
			hiddenRows: [...rows],
			hiddenColumns: sheet.hiddenColumns,
			// A chart can also carry labels saved before its source was hidden.
			charts: sheet.charts?.filter(({ range }) => {
				const source = parseWorkbookRange(range);
				if (!source) return false;
				for (const row of rows)
					if (row >= source.rowStart && row <= source.rowEnd) return false;
				for (const column of columns)
					if (column >= source.columnStart && column <= source.columnEnd)
						return false;
				return true;
			}),
			columns: sheet.columns.map((column, index) =>
				columns.has(index)
					? { id: `hidden-${index}`, label: "Hidden", width: 120 }
					: column,
			),
			rows: sheet.rows.map((row, index) =>
				rows.has(index)
					? []
					: row.map((cell, column) => {
							if (!cell || columns.has(column)) return null;
							// Keep the displayed result without sending its formula or dependencies.
							if (!isFormulaCell(cell)) return cell;
							// An address built from cells could show a hidden value.
							const link =
								cell.link !== undefined || writtenLinkAddress(cell.input)
									? workbookCellLink(cell)
									: undefined;
							return {
								...(link ? { link } : {}),
								input: cell.value === null ? "" : String(cell.value),
								value: cell.value,
								format:
									typeof cell.value === "string"
										? { ...cell.format, numberFormat: "text" as const }
										: cell.format,
							};
						}),
			),
		}));
	return projectWorkbook({ ...workbook, sheets });
}
