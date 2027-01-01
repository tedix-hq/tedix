import type {
	OsWorkbookCell,
	OsWorkbookSheet,
} from "../schemas/os-output-workbook";
import {
	shownNumberFormat,
	spreadsheetDate,
	spreadsheetSerial,
} from "@tedix/api-contract/utils/workbook-number-format";

export type DateOrder = "ymd" | "dmy" | "mdy";
type DateParts = [year: number, month: number, day: number];
export type DateValidationSheet = Pick<OsWorkbookSheet, "filter"> & {
	columns?: ReadonlyArray<
		Pick<OsWorkbookSheet["columns"][number], "label" | "dateValidation">
	>;
};

function validDate(year: number, month: number, day: number): DateParts[] {
	if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return [];
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	return date.getUTCMonth() === month - 1 ? [[year, month, day]] : [];
}

export function readDates(
	text: string,
	order: DateOrder,
	requireOrder = false,
): DateParts[] {
	const iso = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})$/.exec(text);
	if (iso) return validDate(Number(iso[1]), Number(iso[3]), Number(iso[4]));
	if (requireOrder && order === "ymd") return [];
	const local = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4})$/.exec(text);
	if (!local) return [];
	const first = Number(local[1]);
	const second = Number(local[3]);
	const year = Number(local[4]);
	const monthFirst = validDate(year, first, second);
	const dayFirst = validDate(year, second, first);
	if (first === second) return monthFirst;
	if (requireOrder) return order === "dmy" ? dayFirst : monthFirst;
	return order === "dmy"
		? [...dayFirst, ...monthFirst]
		: [...monthFirst, ...dayFirst];
}

export function formatDate([year, month, day]: DateParts, format: DateOrder) {
	const y = String(year).padStart(4, "0");
	const m = String(month).padStart(2, "0");
	const d = String(day).padStart(2, "0");
	if (format === "dmy") return `${d}/${m}/${y}`;
	if (format === "mdy") return `${m}/${d}/${y}`;
	return `${y}-${m}-${d}`;
}

type CheckedDate =
	| { kind: "valid"; serial: number }
	| { kind: "ambiguous"; choices: string[] }
	| { kind: "invalid" | "blank" };

export function isDateColumnHeader(
	sheet: DateValidationSheet,
	row: number,
	column: number,
): boolean {
	const filter = sheet.filter;
	return (
		(sheet.columns?.[column]?.dateValidation === "afterHeader" && row === 0) ||
		(filter?.row === row &&
			(!filter.columns.length || filter.columns.includes(column)))
	);
}

/** The only date values eligible for chronological sorting or deadline rules. */
export function checkColumnDate(
	sheet: DateValidationSheet,
	row: number,
	column: number,
	cell: OsWorkbookCell | null | undefined,
): CheckedDate | undefined {
	const validation = sheet.columns?.[column]?.dateValidation;
	if (!validation) return;
	if (isDateColumnHeader(sheet, row, column)) return { kind: "blank" };
	const input = cell?.input.trim() ?? "";
	if (!input) return { kind: "blank" };
	const raw = input.startsWith("=") ? cell?.value : input;
	const text = String(raw ?? "").trim();
	if (!text) return { kind: "blank" };
	const dates = readDates(text, "ymd").map((date) => formatDate(date, "ymd"));
	if (dates.length > 1) return { kind: "ambiguous", choices: dates };
	if (dates[0])
		return {
			kind: "valid",
			serial: spreadsheetSerial(new Date(`${dates[0]}T00:00:00Z`)),
		};
	if (
		typeof cell?.value === "number" &&
		(typeof raw === "number" || /^-?\d+$/.test(text)) &&
		shownNumberFormat(cell) === "date"
	) {
		const serial = cell.value;
		const year = spreadsheetDate(serial).getUTCFullYear();
		if (Number.isInteger(serial) && serial !== 60 && year >= 1 && year <= 9999)
			return { kind: "valid", serial };
	}
	return { kind: "invalid" };
}
