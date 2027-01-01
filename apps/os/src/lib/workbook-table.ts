import type {
	OsWorkbookCellFormat,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { readDates } from "@tedix/api-contract/utils/workbook-dates";
import { isErrorValue } from "@tedix/api-contract/utils/workbook-filter";
import { parseCellLabel } from "./sheet-grid";
import type { WorkbookRange } from "./workbook-structure";

/** A one-column range grown to the table bounded by empty rows and columns. */
export function tableRange(
	sheet: OsWorkbookSheet,
	range: WorkbookRange,
): WorkbookRange {
	if (range.columnStart !== range.columnEnd) return range;
	const result = { ...range };
	const occupied = (row: number, column: number) =>
		!!sheet.rows[row]?.[column]?.input.trim();
	while (
		result.rowStart < result.rowEnd &&
		!occupied(result.rowStart, result.columnStart)
	)
		result.rowStart++;
	while (
		result.rowEnd > result.rowStart &&
		!occupied(result.rowEnd, result.columnStart)
	)
		result.rowEnd--;
	if (
		result.rowStart === result.rowEnd &&
		!occupied(result.rowStart, result.columnStart)
	)
		return range;
	const rowHasData = (row: number) => {
		for (let col = result.columnStart; col <= result.columnEnd; col++)
			if (occupied(row, col)) return true;
		return false;
	};
	const columnHasData = (column: number) => {
		for (let row = result.rowStart; row <= result.rowEnd; row++)
			if (occupied(row, column)) return true;
		return false;
	};
	let changed = true;
	while (changed) {
		const previous = { ...result };
		while (result.rowStart > 0 && rowHasData(result.rowStart - 1))
			result.rowStart--;
		while (
			result.rowEnd + 1 < sheet.rows.length &&
			rowHasData(result.rowEnd + 1)
		)
			result.rowEnd++;
		while (result.columnStart > 0 && columnHasData(result.columnStart - 1))
			result.columnStart--;
		while (
			result.columnEnd + 1 < sheet.columns.length &&
			columnHasData(result.columnEnd + 1)
		)
			result.columnEnd++;
		changed =
			result.rowStart !== previous.rowStart ||
			result.rowEnd !== previous.rowEnd ||
			result.columnStart !== previous.columnStart ||
			result.columnEnd !== previous.columnEnd;
	}
	return result;
}

/** Text above numbers, or a frozen or bold first row, reads as headings. */
export function hasHeaderRow(
	sheet: OsWorkbookSheet,
	range: WorkbookRange,
	includeFormatting = true,
): boolean {
	if (range.rowStart >= range.rowEnd) return false;
	const first = sheet.rows[range.rowStart] ?? [];
	const below = sheet.rows.slice(range.rowStart + 1, range.rowEnd + 1);
	let headings = false;
	let numbers = false;
	for (let column = range.columnStart; column <= range.columnEnd; column++) {
		if (!below.some((row) => typeof row[column]?.value === "number")) continue;
		numbers = true;
		const value = first[column]?.value;
		if (typeof value === "number") return false;
		headings ||= typeof value === "string" && value !== "";
	}
	if (numbers) return headings;
	if (!includeFormatting) return false;
	const filled = first
		.slice(range.columnStart, range.columnEnd + 1)
		.filter((cell) => cell?.input.trim());
	return (
		filled.length > 0 &&
		(sheet.frozenRows === range.rowStart + 1 ||
			(filled.every((cell) => cell?.format?.bold) &&
				!below[0]
					?.slice(range.columnStart, range.columnEnd + 1)
					.some((cell) => cell?.format?.bold)))
	);
}

/** The cells a formula adds up when it is one function over one range. */
function summedRange(input: string | undefined) {
	const match =
		/^=\s*(?:SUM|AVERAGE|MIN|MAX|MEDIAN)\(\s*(\$?[A-Z]+\$?\d+):(\$?[A-Z]+\$?\d+)\s*\)$/i.exec(
			input ?? "",
		);
	const from = match && parseCellLabel(match[1]!.replaceAll("$", ""));
	const to = match && parseCellLabel(match[2]!.replaceAll("$", ""));
	return from && to ? { from, to } : null;
}

/** The range without a last row that totals the rows above it. */
export function withoutTotalRow(
	sheet: OsWorkbookSheet,
	range: WorkbookRange,
): WorkbookRange {
	const totals = (row: number, column: number) => {
		const summed = summedRange(sheet.rows[row]?.[column]?.input);
		return (
			!!summed &&
			summed.from.column === column &&
			summed.to.column === column &&
			summed.from.row >= range.rowStart &&
			summed.to.row > summed.from.row &&
			summed.to.row < row
		);
	};
	for (let column = range.columnStart; column <= range.columnEnd; column++)
		// A running total has the same kind of formula on every row.
		if (
			range.rowEnd - range.rowStart > 1 &&
			totals(range.rowEnd, column) &&
			!totals(range.rowEnd - 1, column)
		)
			return { ...range, rowEnd: range.rowEnd - 1 };
	return range;
}

/** The cell a formula moves by some days, as in =A2+1 or ='Week 14'!A2+7. */
function shiftedCell(
	sheet: OsWorkbookSheet,
	input: string,
	sheets: readonly OsWorkbookSheet[],
) {
	const match =
		/^=\s*(?:('(?:[^']|'')+'|[A-Za-z_][A-Za-z0-9_ ]*)!)?(\$?[A-Z]+\$?\d+)\s*[+-]\s*\d+\s*$/i.exec(
			input,
		);
	if (!match) return undefined;
	const name = match[1]?.replace(/^'|'$/g, "").replaceAll("''", "'");
	const source =
		name === undefined
			? sheet
			: sheets.find((item) => item.name.toLowerCase() === name.toLowerCase());
	const at = parseCellLabel(match[2]!.replaceAll("$", ""));
	return at ? source?.rows[at.row]?.[at.column] : undefined;
}

/**
 * A total is written like its amounts, and a date some days on as a date,
 * unless the cell has a format already.
 */
export function totalFormat(
	sheet: OsWorkbookSheet,
	input: string,
	format: OsWorkbookCellFormat | undefined,
	sheets: readonly OsWorkbookSheet[] = [],
): OsWorkbookCellFormat | undefined {
	if ((format?.numberFormat ?? "automatic") !== "automatic") return format;
	const shifted = shiftedCell(sheet, input, sheets);
	if (
		shifted &&
		(shifted.format?.numberFormat === "date" ||
			(!shifted.input.startsWith("=") &&
				readDates(shifted.input.trim(), "ymd").length === 1))
	)
		return { ...format, numberFormat: "date" };
	const summed = summedRange(input);
	const amounts = summed
		? sheet.rows
				.slice(summed.from.row, summed.to.row + 1)
				.flatMap((row) =>
					row
						.slice(summed.from.column, summed.to.column + 1)
						.flatMap((cell) => cell?.format ?? []),
				)
		: [];
	const first = amounts[0];
	if (first?.numberFormat === "currency")
		return {
			...format,
			numberFormat: "currency",
			...(first.currency ? { currency: first.currency } : {}),
		};
	if (first?.numberFormat === "number")
		return {
			...format,
			numberFormat: "number",
			decimals: Math.max(...amounts.map((item) => item.decimals ?? 2)),
		};
	return format;
}

/**
 * The formula for the hours between two times, for a cell that only takes one
 * time from another: that alone is a part of a day, such as 0.35.
 */
export function hoursFormula(
	sheet: OsWorkbookSheet,
	input: string | undefined,
): string | undefined {
	const match = /^=\s*(\$?[A-Z]+\$?\d+)\s*-\s*(\$?[A-Z]+\$?\d+)\s*$/i.exec(
		input ?? "",
	);
	const isTime = (label: string) => {
		const at = parseCellLabel(label.replaceAll("$", ""));
		const cell = at && sheet.rows[at.row]?.[at.column];
		return (
			cell?.format?.numberFormat === "time" ||
			/^\d{1,2}:\d{2}(:\d{2})?$/.test(cell?.input.trim() ?? "")
		);
	};
	// MOD also counts a shift that ends after midnight.
	return match && isTime(match[1]!) && isTime(match[2]!)
		? `=MOD(${match[1]}-${match[2]},1)*24`
		: undefined;
}

/** Close what a formula leaves open, as in =SUM(B2:B4. */
export function closeFormula(input: string): string {
	if (!input.startsWith("=")) return input;
	const open = input.replace(/"[^"]*"|'[^']*'/g, "");
	if (/["']/.test(open)) return input;
	const missing = open.split("(").length - open.split(")").length;
	return missing > 0 ? input.trimEnd() + ")".repeat(missing) : input;
}

const ERROR_HELP: Readonly<Record<string, string>> = {
	"#ERROR!": "This formula is not finished or has a typing mistake.",
	"#NAME?": "This formula uses a function or name that does not exist.",
	"#VALUE!": "This formula needs a number but found text.",
	"#DIV/0!": "This formula divides by zero or by an empty cell.",
	"#REF!": "This formula points to cells that no longer exist.",
	"#N/A": "The value this formula looks for was not found.",
	"#NUM!": "This formula's result is too large or not a number.",
	"#CYCLE!":
		"This formula uses its own cell, directly or through another cell.",
};

/** What an error in a cell means, in plain words. */
export function errorHelp(value: unknown): string {
	return (
		ERROR_HELP[String(value)] ??
		(isErrorValue(value) ? "This formula could not be worked out." : "")
	);
}
