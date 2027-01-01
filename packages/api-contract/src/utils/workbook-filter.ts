import type { OsWorkbookSheet } from "../schemas/os-output-workbook";
import {
	checkColumnDate,
	type DateValidationSheet,
} from "@tedix/api-contract/utils/workbook-dates";
import {
	shownNumberFormat,
	workbookDateInputSerial,
} from "@tedix/api-contract/utils/workbook-number-format";

type SheetFilter = NonNullable<OsWorkbookSheet["filter"]>;

/** A computed spreadsheet error such as `#DIV/0!`, `#REF!` or `#CYCLE!`. */
export function isErrorValue(value: unknown): boolean {
	return typeof value === "string" && /^#[A-Z0-9/]+[!?]$/.test(value);
}

/** A cell's value as a filter compares it: n:12, s:text, b:1, e:#N/A, or z: for blank. */
export function filterToken(
	cell: { value?: unknown; input?: string } | null | undefined,
): string {
	const value = cell?.value;
	if (value === null || value === undefined || value === "")
		return cell?.input && !cell.input.startsWith("=")
			? `s:${cell.input}`
			: "z:";
	if (isErrorValue(value)) return `e:${value}`;
	if (typeof value === "number") return `n:${value}`;
	if (typeof value === "boolean") return `b:${value ? "1" : "0"}`;
	return `s:${String(value)}`;
}

export function filterEnd(rowCount: number, filter: SheetFilter): number {
	return Math.min(filter.endRow, rowCount - 1);
}

export function hiddenFilterRows(
	filter: SheetFilter,
	rowCount: number,
	tokenAt: (row: number, column: number) => string,
): Set<number> {
	const hidden = new Set<number>();
	const rules = Object.entries(filter.criteria)
		.filter(([, tokens]) => tokens.length)
		.map(([column, tokens]) => [Number(column), new Set(tokens)] as const);
	if (!rules.length) return hidden;
	for (let row = filter.row + 1; row <= filterEnd(rowCount, filter); row++) {
		if (rules.some(([column, tokens]) => !tokens.has(tokenAt(row, column))))
			hidden.add(row);
	}
	return hidden;
}

type Cell = OsWorkbookSheet["rows"][number][number] | undefined;

/** Only explicit spreadsheet dates and unambiguous ISO dates are comparable. */
export function filterDateDay(
	cell: Cell,
	date?: ReturnType<typeof checkColumnDate>,
): number | undefined {
	if (date) return date.kind === "valid" ? date.serial : undefined;
	const value = cell?.value ?? cell?.input;
	if (typeof value === "string")
		return workbookDateInputSerial(value, { numberFormat: "date" });
	if (
		typeof value !== "number" ||
		!["date", "datetime"].includes(shownNumberFormat(cell))
	)
		return undefined;
	const day = Math.floor(value);
	return day >= 1 && day !== 60 && day <= 2958465 ? day : undefined;
}

function filterAmount(cell: Cell, blank: number): number {
	const value = cell?.value ?? cell?.input;
	if (value == null || value === "") return blank;
	if (typeof value === "number") return value;
	return typeof value === "string" &&
		/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value.trim())
		? Number(value)
		: NaN;
}

type FilterSheet = Pick<OsWorkbookSheet, "rows"> & DateValidationSheet;

export function filteredRows(
	sheet: FilterSheet,
	onUnknown?: (row: number) => void,
): Set<number> {
	const { filter, rows } = sheet;
	if (!filter) return new Set();
	const hidden = hiddenFilterRows(filter, rows.length, (row, column) =>
		filterToken(rows[row]?.[column]),
	);
	for (const [key, rule] of Object.entries(filter.conditions ?? {})) {
		const column = Number(key);
		const cutoff =
			rule.kind === "dateBefore"
				? workbookDateInputSerial(rule.day, { numberFormat: "date" })
				: undefined;
		for (
			let row = filter.row + 1;
			row <= filterEnd(rows.length, filter);
			row++
		) {
			const cell = rows[row]?.[column];
			if (rule.kind === "openBalance") {
				const paid =
					rule.paidColumn === undefined
						? 0
						: filterAmount(rows[row]?.[rule.paidColumn], 0);
				const amount = filterAmount(cell, NaN);
				if (!Number.isFinite(amount) || !Number.isFinite(paid))
					onUnknown?.(row);
				if (!(amount > paid)) hidden.add(row);
			} else {
				const day = filterDateDay(
					cell,
					checkColumnDate(sheet, row, column, cell),
				);
				if (day !== undefined && cutoff !== undefined && day >= cutoff)
					hidden.add(row);
				if (day === undefined) onUnknown?.(row);
			}
		}
	}
	return hidden;
}

/**
 * Table rows (counted from 1) a condition cannot judge, because the cell is
 * empty or is not a date or amount it can read. An unread date stays visible;
 * an unread amount is hidden. Rows another rule hides are not listed.
 */
export function uncomparedRows(sheet: FilterSheet): {
	stays: number[];
	hidden: number[];
} {
	const { filter } = sheet;
	const unread = new Set<number>();
	const hidden = filteredRows(sheet, (row) => unread.add(row));
	if (!filter || !unread.size) return { stays: [], hidden: [] };
	const hiddenByOthers = filteredRows({
		...sheet,
		filter: {
			...filter,
			conditions: Object.fromEntries(
				Object.entries(filter.conditions ?? {}).filter(
					([, rule]) => rule.kind !== "openBalance",
				),
			),
		},
	});
	const rows = [...unread].sort((a, b) => a - b);
	return {
		stays: rows.filter((row) => !hidden.has(row)).map((row) => row + 1),
		hidden: rows
			.filter((row) => hidden.has(row) && !hiddenByOthers.has(row))
			.map((row) => row + 1),
	};
}

/** Both manually hidden rows and rows omitted by the current filter. */
export function invisibleRows(
	sheet: FilterSheet & Pick<OsWorkbookSheet, "hiddenRows">,
): Set<number> {
	const hidden = filteredRows(sheet);
	for (const row of sheet.hiddenRows ?? []) hidden.add(row);
	return hidden;
}
