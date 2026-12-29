import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import { spreadsheetColumnLabel } from "./office-file-blocks";

export function isWorkbookGridLabel(
	column: OsWorkbookSheet["columns"][number],
	index: number,
): boolean {
	if (column.gridLabel !== undefined) return column.gridLabel;
	// Older sheets stored grid letters as titles. Only infer them for IDs
	// created by the grid or workbook conversion, not arbitrary named columns.
	const ordinal = /^column-([1-9]\d*)$/.exec(column.id);
	if (ordinal) {
		const originalIndex = Number(ordinal[1]) - 1;
		return (
			Number.isSafeInteger(originalIndex) &&
			column.label === spreadsheetColumnLabel(originalIndex)
		);
	}
	return (
		/^column-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(column.id) &&
		column.label === spreadsheetColumnLabel(index)
	);
}

export function workbookColumnHeaders(
	columns: OsWorkbookSheet["columns"],
): Array<string | null> {
	const headers = columns.map((column, index) =>
		isWorkbookGridLabel(column, index) ? null : column.label,
	);
	return headers.some((header) => header !== null) ? headers : [];
}
