import type {
	OsWorkbookCell,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	readDates,
	type DateOrder,
	type DateParts,
} from "../lib/sheet-text-dates";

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

function formatDate([year, month, day]: DateParts, format: DateOrder) {
	const y = String(year).padStart(4, "0");
	const m = String(month).padStart(2, "0");
	const d = String(day).padStart(2, "0");
	if (format === "dmy") return `${d}/${m}/${y}`;
	if (format === "mdy") return `${m}/${d}/${y}`;
	return `${y}-${m}-${d}`;
}

function cellText(cell: OsWorkbookCell | null | undefined) {
	return String(cell?.value ?? "").trim();
}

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

export function appendCleanupColumns(
	sheet: OsWorkbookSheet,
	output: { label: string; values: ReadonlyMap<number, string> }[],
	skipFirstRow: boolean,
	makeColumn: (index: number) => OsWorkbookSheet["columns"][number],
): OsWorkbookSheet {
	const textCell = (input: string | undefined): OsWorkbookCell | null =>
		input === undefined
			? null
			: { input, value: input, format: { numberFormat: "text" } };
	return {
		...sheet,
		columns: [
			...sheet.columns,
			...output.map(({ label }, index) => ({
				...makeColumn(sheet.columns.length + index),
				label,
				gridLabel: false,
			})),
		],
		rows: sheet.rows.map((cells, row) => [
			...Array.from(
				{ length: sheet.columns.length },
				(_, index) => cells[index] ?? null,
			),
			...output.map(({ label, values }) =>
				textCell(skipFirstRow && row === 0 ? label : values.get(row)),
			),
		]),
	};
}
