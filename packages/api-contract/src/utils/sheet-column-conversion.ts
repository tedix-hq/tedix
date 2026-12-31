import type { SheetContent } from "../schemas/os-output-content";
import type {
	OsWorkbookCell,
	OsWorkbookSheet,
} from "../schemas/os-output-workbook";
import { OS_SHEET_MAX_COLUMNS } from "./os-output-limits";
import { spreadsheetColumnLabel } from "./workbook-column-labels";
import {
	activeWorkbookSheet,
	isFormulaCell,
	projectWorkbook,
} from "./workbook-literals";
import { workbookDateInputSerial } from "./workbook-number-format";
import { formatDate, readDates, type DateOrder } from "./workbook-dates";

export const CONVERSION_FORMATS = [
	"de-DE",
	"en-US",
	"dmy",
	"mdy",
	"ymd",
] as const;
export type ConversionFormat = (typeof CONVERSION_FORMATS)[number];
export type ConversionIssue =
	| "blank"
	| "ambiguous"
	| "invalid"
	| "format"
	| "leadingZero";

export type ConversionRow = { row: number; text: string } & (
	| { cell: OsWorkbookCell; issue?: never }
	| { issue: ConversionIssue; cell?: never }
);

export function cellText(cell: OsWorkbookCell | null | undefined) {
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

export function conversionSourceLabel(
	sheet: OsWorkbookSheet,
	index: number,
	hasHeaders: boolean,
) {
	const { label, gridLabel } = sheet.columns[index]!;
	const letter = spreadsheetColumnLabel(index);
	const heading =
		hasHeaders && String(sheet.rows[0]?.[index]?.value ?? "").trim();
	if (heading) return `${letter} — ${heading}`;
	return gridLabel || letter === label ? letter : `${letter} — ${label}`;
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

/**
 * The conversion behind the cleanup button's "Convert an amount or date
 * column", for callers without the dialog. Results go in a new column; the
 * source cells stay as they are. Values that are not clear stay unchanged and
 * are returned with their cell.
 */
export function planColumnConversionColumn(
	sheet: OsWorkbookSheet,
	column: number,
	format: ConversionFormat,
	firstRowIsHeader: boolean,
	suffix = ": converted",
) {
	const rows = planColumnConversion(sheet, column, format, firstRowIsHeader);
	const values = new Map(
		rows.flatMap(({ row, cell }) => (cell ? [[row, cell] as const] : [])),
	);
	const letter = spreadsheetColumnLabel(column);
	return {
		label:
			conversionSourceLabel(sheet, column, firstRowIsHeader).slice(0, 185) +
			suffix,
		values,
		blank: rows.filter(({ issue }) => issue === "blank").length,
		unchanged: rows.flatMap(({ row, text, issue }) =>
			issue && issue !== "blank"
				? [
						{
							cell: `${letter}${row + 1}`,
							text: text.slice(0, 200),
							reason: issue,
						},
					]
				: [],
		),
	};
}

export class SheetConversionError extends Error {}

/** Convert one column of the active sheet into a new last column. */
export function applySheetColumnConversion(
	content: SheetContent,
	{
		column,
		format,
		firstRowIsHeader,
	}: { column: number; format: ConversionFormat; firstRowIsHeader: boolean },
) {
	const active = activeWorkbookSheet(content.workbook);
	if (column >= active.columns.length)
		throw new SheetConversionError(
			`Column ${column} does not exist; the sheet has ${active.columns.length} columns (zero-based).`,
		);
	if (active.columns.length >= OS_SHEET_MAX_COLUMNS)
		throw new SheetConversionError(
			"There is no room for a result column on this sheet.",
		);
	const plan = planColumnConversionColumn(
		active,
		column,
		format,
		firstRowIsHeader,
	);
	if (!plan.values.size)
		throw new SheetConversionError(
			plan.unchanged.length
				? `Nothing was converted. Unclear values, left unchanged: ${plan.unchanged
						.map(({ cell, text, reason }) => `${cell} "${text}" (${reason})`)
						.join(", ")}. Ask the person which reading is right.`
				: "Nothing to convert: the column has no values.",
		);
	const workbook = {
		...content.workbook,
		sheets: content.workbook.sheets.map((sheet) =>
			sheet.id === active.id
				? appendCleanupColumns(
						sheet,
						[{ label: plan.label, values: plan.values }],
						firstRowIsHeader,
						(index) => ({
							id: `column-${crypto.randomUUID()}`,
							label: spreadsheetColumnLabel(index),
							gridLabel: true,
							width: 120,
						}),
					)
				: sheet,
		),
	};
	return {
		content: projectWorkbook(workbook),
		conversion: {
			resultColumn: active.columns.length,
			converted: plan.values.size,
			blank: plan.blank,
			unchanged: plan.unchanged,
		},
	};
}
