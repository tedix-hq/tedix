import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";

/** Grid metrics in CSS pixels. */
export const ROW = 24,
	HEAD = 22,
	INDEX = 40,
	COLUMN = 100;

export const columnWidth = (s: OsWorkbookSheet, column: number) =>
	s.columns[column]?.width ?? COLUMN;
export const shownColumnWidth = (s: OsWorkbookSheet, column: number) =>
	s.hiddenColumns?.includes(column) ? 0 : columnWidth(s, column);
export const columnLeft = (s: OsWorkbookSheet, column: number) => {
	let left = INDEX;
	for (let i = 0; i < column; i++) left += shownColumnWidth(s, i);
	return left;
};
