import type {
	OsWorkbookCell,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { isFormulaCell } from "@tedix/api-contract/utils/workbook-literals";
import { workbookDateInputSerial } from "@tedix/api-contract/utils/workbook-number-format";
import {
	readDates,
	type DateOrder,
	type DateParts,
} from "../lib/sheet-text-dates";

export type ConversionFormat = "de-DE" | "en-US" | DateOrder;
type ConversionIssue =
	| "blank"
	| "ambiguous"
	| "invalid"
	| "format"
	| "leadingZero";

type ConversionRow = { row: number; text: string } & (
	| { cell: OsWorkbookCell; issue?: never }
	| { issue: ConversionIssue; cell?: never }
);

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

const amountPatterns = {
	"de-DE": /^([+-]?(?:\d+|[1-9]\d{0,2}(?:\.\d{3})+))(?:,(\d+))?$/,
	"en-US": /^([+-]?(?:\d+|[1-9]\d{0,2}(?:,\d{3})+))(?:\.(\d+))?$/,
};

function readAmount(text: string, locale: keyof typeof amountPatterns) {
	const match = amountPatterns[locale].exec(text);
	if (!match) return undefined;
	const integer = match[1]!.replace(/[.,]/g, "");
	const fraction = match[2] ?? "";
	return {
		value: Number(fraction ? `${integer}.${fraction}` : integer),
		decimals: fraction.length,
		significantDigits: `${integer.replace(/^[+-]/, "")}${fraction}`
			.replace(/^0+/, "")
			.replace(/0+$/, "").length,
	};
}

function convertAmount(
	text: string,
	locale: keyof typeof amountPatterns,
): OsWorkbookCell | ConversionIssue {
	const match =
		/^([+-]?)\s*(?:(€|EUR|USD|GBP|CHF)\s*)?([+-]?\d[\d.,]*)(?:\s*(€|EUR|USD|GBP|CHF))?$/i.exec(
			text,
		);
	if (!match) return "invalid";
	const [, sign, before, digits, after] = match;
	if ((before && after) || (sign && /^[+-]/.test(digits!))) return "invalid";
	const body = `${sign}${digits}`;
	if (/^[+-]?0\d/.test(body)) return "leadingZero";
	const amount = readAmount(body, locale);
	const alternate = readAmount(body, locale === "de-DE" ? "en-US" : "de-DE");
	if (!amount) return alternate ? "format" : "invalid";
	if (alternate && alternate.value !== amount.value) return "ambiguous";
	if (
		!Number.isFinite(amount.value) ||
		amount.significantDigits > 15 ||
		amount.decimals > 15
	)
		return "invalid";
	const mark = before ?? after;
	const currency = mark === "€" ? "EUR" : mark?.toUpperCase();
	return {
		input: String(amount.value),
		value: amount.value,
		format: {
			numberFormat: currency ? "currency" : "number",
			...(currency ? { currency } : {}),
			decimals: amount.decimals,
		},
	};
}

function convertDate(
	text: string,
	order: DateOrder,
): OsWorkbookCell | ConversionIssue {
	const candidates = readDates(text, order);
	if (candidates.length > 1) return "ambiguous";
	if (!candidates.length) return "invalid";
	const date = readDates(text, order, true)[0];
	if (!date) return "format";
	const input = formatDate(date, "ymd");
	const format = { numberFormat: "date" } as const;
	const value = workbookDateInputSerial(input, format);
	return value === undefined ? "invalid" : { input, value, format };
}

function convertCell(
	source: OsWorkbookCell,
	text: string,
	format: ConversionFormat,
) {
	if (isFormulaCell(source)) return "invalid";
	const amount = format === "de-DE" || format === "en-US";
	if (typeof source.value === "string")
		return amount ? convertAmount(text, format) : convertDate(text, format);
	if (typeof source.value !== "number") return "invalid";
	const { numberFormat, decimals, currency } = source.format ?? {};
	if (!amount && numberFormat === "date")
		return {
			input: source.input,
			value: source.value,
			format: { numberFormat },
		};
	if (
		amount &&
		(!numberFormat ||
			["automatic", "number", "integer", "currency"].includes(numberFormat))
	) {
		if (/^[+-]?0\d/.test(source.input.trim())) return "leadingZero";
		return {
			input: String(source.value),
			value: source.value,
			format: {
				...(numberFormat ? { numberFormat } : {}),
				...(decimals !== undefined ? { decimals } : {}),
				...(currency ? { currency } : {}),
			},
		};
	}
	return "invalid";
}

export function planColumnConversion(
	sheet: OsWorkbookSheet,
	column: number,
	format: ConversionFormat,
	skipFirstRow: boolean,
): ConversionRow[] {
	return sheet.rows.slice(Number(skipFirstRow)).map((cells, index) => {
		const row = index + Number(skipFirstRow);
		const source = cells[column];
		const text = cellText(source);
		if (!source || !text) return { row, text, issue: "blank" };
		const result = convertCell(source, text, format);
		return typeof result === "string"
			? { row, text, issue: result }
			: { row, text, cell: result };
	});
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
	output: {
		label: string;
		values: ReadonlyMap<number, string | OsWorkbookCell>;
	}[],
	skipFirstRow: boolean,
	makeColumn: (index: number) => OsWorkbookSheet["columns"][number],
): OsWorkbookSheet {
	const resultCell = (
		result: string | OsWorkbookCell | undefined,
	): OsWorkbookCell | null =>
		typeof result === "string"
			? { input: result, value: result, format: { numberFormat: "text" } }
			: (result ?? null);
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
				resultCell(skipFirstRow && row === 0 ? label : values.get(row)),
			),
		]),
	};
}
