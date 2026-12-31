import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import { cellText } from "@tedix/api-contract/utils/sheet-column-conversion";
import {
	formatDate,
	readDates,
	type DateOrder,
} from "@tedix/api-contract/utils/workbook-dates";

export interface CleanupOptions {
	nameColumn?: number;
	dateColumn?: number;
	blankColumn?: number;
	keyColumn?: number;
	dateOrder: DateOrder;
	dateFormat: DateOrder;
	skipFirstRow: boolean;
}

type ReviewRow = { row: number; text: string };

export function planSheetCleanup(
	sheet: OsWorkbookSheet,
	{
		nameColumn,
		dateColumn,
		blankColumn,
		keyColumn,
		dateOrder,
		dateFormat,
		skipFirstRow,
	}: CleanupOptions,
) {
	const names = new Map<number, [string, string]>();
	const nameReview: ReviewRow[] = [];
	const dates = new Map<number, string>();
	const dateReview: (ReviewRow & { choices: string[] })[] = [];
	const blanks = new Set<number>();
	const keys = new Map<string, { key: string; rows: number[] }>();
	const start = Number(skipFirstRow);
	for (const [row, cells] of sheet.rows.entries()) {
		if (row < start) continue;
		const name = nameColumn === undefined ? "" : cellText(cells[nameColumn]);
		if (name) {
			const split = /^(\S+)\s+(.+)$/s.exec(name);
			if (split && !name.includes(",")) names.set(row, [split[1]!, split[2]!]);
			else nameReview.push({ row, text: name });
		}
		const date = dateColumn === undefined ? "" : cellText(cells[dateColumn]);
		if (date) {
			const choices = readDates(date, dateOrder).map((value) =>
				formatDate(value, dateFormat),
			);
			if (choices.length === 1) dates.set(row, choices[0]!);
			else dateReview.push({ row, text: date, choices });
		}
		if (blankColumn !== undefined && !cellText(cells[blankColumn]))
			blanks.add(row);
		const key = keyColumn === undefined ? "" : cellText(cells[keyColumn]);
		if (key) {
			const match = key.toLowerCase();
			const group = keys.get(match);
			if (group) group.rows.push(row);
			else keys.set(match, { key, rows: [row] });
		}
	}
	return {
		rowCount: Math.max(0, sheet.rows.length - start),
		names,
		nameReview,
		dates,
		dateReview,
		blanks,
		groups: [...keys.values()].filter(({ rows }) => rows.length > 1),
	};
}
