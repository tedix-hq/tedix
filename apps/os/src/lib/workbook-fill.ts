import { OS_SHEET_MAX_ROWS } from "@tedix/api-contract/utils/os-output-limits";
import type {
	OsWorkbook,
	OsWorkbookCell,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { offsetFormula } from "@tedix/api-contract/utils/os-workbook-pivot";
import {
	type DateOrder,
	readDates,
} from "@tedix/api-contract/utils/workbook-dates";
import { changeSheet, emptyCell } from "./workbook-references";
import type { WorkbookRange } from "./workbook-structure";

/**
 * Fill a range from its first row (down) or first column (right): inputs and
 * formats copy across, formulas keep pointing at the same relative cells.
 * Hidden rows keep what they hold.
 */
export function fillRange(
	workbook: OsWorkbook,
	sheetId: string,
	range: WorkbookRange,
	direction: "down" | "right",
	hiddenRows?: ReadonlySet<number>,
): OsWorkbook {
	return changeSheet(workbook, sheetId, (sheet) => {
		const rows = sheet.rows.map((row) => [...row]);
		for (let r = range.rowStart; r <= range.rowEnd; r++) {
			if (hiddenRows?.has(r)) continue;
			for (let c = range.columnStart; c <= range.columnEnd; c++) {
				const fromRow = direction === "down" ? range.rowStart : r;
				const fromColumn = direction === "right" ? range.columnStart : c;
				if (r === fromRow && c === fromColumn) continue;
				const source = sheet.rows[fromRow]?.[fromColumn] ?? emptyCell();
				if (!rows[r]) continue;
				const target: OsWorkbookCell = {
					...(rows[r]![c] ?? emptyCell()),
					input: offsetFormula(source.input, r - fromRow, c - fromColumn),
				};
				if (source.format) target.format = source.format;
				else delete target.format;
				rows[r]![c] = target;
			}
		}
		return { ...sheet, rows };
	});
}

const DAY_MS = 86_400_000;

/** Weekday and month names in English and German, in the order they repeat. */
const NAME_CYCLES = [
	"monday tuesday wednesday thursday friday saturday sunday",
	"mon tue wed thu fri sat sun",
	"montag dienstag mittwoch donnerstag freitag samstag sonntag",
	"mo di mi do fr sa so",
	"january february march april may june july august september october november december",
	"jan feb mar apr may jun jul aug sep oct nov dec",
	"januar februar märz april mai juni juli august september oktober november dezember",
	"jan feb mär apr mai jun jul aug sep okt nov dez",
].map((names) => names.split(" "));

const mod = (value: number, size: number) => ((value % size) + size) % size;

/** Mon, Tue … or March, April …, written the way the first name is. */
function nameSeries(values: string[]): ((k: number) => string) | undefined {
	const names = values.map((value) => value.trim().toLowerCase());
	if (!names.every((name) => /^\p{L}{2,}$/u.test(name))) return undefined;
	const cycle = NAME_CYCLES.find((list) =>
		names.every((name) => list.includes(name)),
	);
	if (!cycle) return undefined;
	const at = names.map((name) => cycle.indexOf(name));
	const step = at.length === 1 ? 1 : mod(at[1]! - at[0]!, cycle.length);
	if (!step || at.some((x, i) => x !== mod(at[0]! + step * i, cycle.length)))
		return undefined;
	const first = values[0]!.trim();
	return (k) => {
		const name = cycle[mod(at[0]! + step * k, cycle.length)]!;
		if (first === first.toUpperCase()) return name.toUpperCase();
		return first === first.toLowerCase()
			? name
			: name[0]!.toUpperCase() + name.slice(1);
	};
}

/**
 * Dates continue day by day, or by the step of the first two, across month and
 * year ends. Two dates on the same day of different months continue by month.
 */
function dateSeries(values: string[]): ((k: number) => string) | undefined {
	const orders: DateOrder[] = ["ymd", "dmy", "mdy"];
	for (const order of orders) {
		const dates = values.map(
			(value) => readDates(value.trim(), order, true)[0],
		);
		if (!dates.every((date) => date !== undefined)) continue;
		// Which comes first in 4/5/2026 is unknown, unless the series tells.
		if (order !== "ymd" && readDates(values[0]!.trim(), order).length > 1)
			return undefined;
		const first = dates[0]!,
			second = dates[1];
		const months = second
			? (second[0] - first[0]) * 12 + second[1] - first[1]
			: 0;
		const byMonth = months !== 0 && second![2] === first[2];
		const day = ([y, m, d]: readonly [number, number, number]) =>
			Date.UTC(y, m - 1, d) / DAY_MS;
		const step = second ? day(second) - day(first) : 1;
		const at = (k: number) => {
			const date = new Date(
				byMonth
					? Date.UTC(first[0], first[1] - 1 + months * k, 1)
					: (day(first) + step * k) * DAY_MS,
			);
			const year = date.getUTCFullYear(),
				month = date.getUTCMonth() + 1;
			const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
			return [
				year,
				month,
				byMonth ? Math.min(first[2], last) : date.getUTCDate(),
			] as const;
		};
		if (dates.some((date, k) => day(date!) !== day(at(k)))) return undefined;
		const separator = /\D/.exec(values[0]!.trim())![0];
		const padded = values.some((value) => /(^|\D)0\d/.test(value.trim()));
		const two = (value: number) =>
			padded || order === "ymd"
				? String(value).padStart(2, "0")
				: String(value);
		return (k) => {
			const [year, month, date] = at(k);
			const parts = {
				ymd: [String(year), two(month), two(date)],
				dmy: [two(date), two(month), String(year)],
				mdy: [two(month), two(date), String(year)],
			};
			return parts[order].join(separator);
		};
	}
	return undefined;
}

/**
 * The series a drag-fill continues along one line of the source, as
 * spreadsheets do: two or more plain numbers continue their trend (least
 * squares, so 1, 3, 4 works too) and text ending in a number counts on
 * ("Item 1" → "Item 2"; with several, by their common step, keeping zero
 * padding). Dates, weekdays and months go on in the calendar, and a time such
 * as 08:00-16:00 repeats. Anything else, a formula, a blank, or a lone or formatted number,
 * is copied instead (undefined). `at(k)` is the value k places from the
 * line's first source cell; null leaves the cell empty.
 */
export function fillSeries(
	values: string[],
): ((k: number) => string | null) | undefined {
	if (values.some((value) => value === "" || value.startsWith("=")))
		return undefined;
	const calendar = dateSeries(values) ?? nameSeries(values);
	if (calendar) return calendar;
	// A date with two readings, a time, or one shift such as 8-16 is no count.
	if (
		values.some(
			(value) =>
				readDates(value.trim(), "ymd").length > 0 || /\d:\d{2}/.test(value),
		) ||
		(values.length === 1 && /^\s*\d{1,2}\s*[-–]\s*\d{1,2}\s*$/.test(values[0]!))
	)
		return undefined;
	const n = values.length;
	if (
		n >= 2 &&
		values.every((value) =>
			/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(value.trim()),
		)
	) {
		const ys = values.map(Number);
		const mx = (n - 1) / 2,
			my = ys.reduce((sum, y) => sum + y, 0) / n;
		let sxy = 0,
			sxx = 0;
		ys.forEach((y, x) => {
			sxy += (x - mx) * (y - my);
			sxx += (x - mx) ** 2;
		});
		const slope = sxx ? sxy / sxx : 0;
		return (k) => String(Number((my + slope * (k - mx)).toPrecision(12)));
	}
	// Any other number ("1.5", "$5", "1,200", "15%") is copied, as a lone one is.
	if (values.some((value) => /^[-+]?\$?[\d,]*\.?\d+%?$/.test(value.trim())))
		return undefined;
	const parts = values.map((value) => /^(.*?)(\d+)$/.exec(value));
	if (parts.some((part) => !part || part[1] !== parts[0]![1])) return undefined;
	const numbers = parts.map((part) => Number(part![2]));
	const step = n === 1 ? 1 : numbers[1]! - numbers[0]!;
	if (numbers.some((x, i) => x !== numbers[0]! + step * i)) return undefined;
	const [, prefix = "", digits = ""] = parts[0]!;
	return (k) => {
		const x = numbers[0]! + step * k;
		return x < 0
			? null
			: prefix +
					String(x).padStart(digits.startsWith("0") ? digits.length : 1, "0");
	};
}

/**
 * Fill `target` from `source`, the drag-fill way: target grows the source in
 * one direction (up, down, left or right). Each line along that direction
 * continues its series when it has one; otherwise the source block repeats,
 * formulas keep pointing at the same relative cells, formats copy, and an
 * empty source cell clears its target. Hidden rows keep what they hold.
 */
export function dragFill(
	workbook: OsWorkbook,
	sheetId: string,
	source: WorkbookRange,
	target: WorkbookRange,
	hiddenRows?: ReadonlySet<number>,
): OsWorkbook {
	return changeSheet(workbook, sheetId, (sheet) => {
		const rows = sheet.rows.map((row) => [...row]);
		const vertical =
			target.rowStart !== source.rowStart || target.rowEnd !== source.rowEnd;
		const height = source.rowEnd - source.rowStart + 1,
			width = source.columnEnd - source.columnStart + 1;
		const lines = vertical ? width : height;
		for (let line = 0; line < lines; line++) {
			const along = vertical ? height : width;
			const at = (index: number) =>
				vertical
					? sheet.rows[source.rowStart + index]?.[source.columnStart + line]
					: sheet.rows[source.rowStart + line]?.[source.columnStart + index];
			const series = fillSeries(
				Array.from({ length: along }, (_, index) => at(index)?.input ?? ""),
			);
			const from = vertical ? target.rowStart : target.columnStart,
				to = vertical ? target.rowEnd : target.columnEnd,
				start = vertical ? source.rowStart : source.columnStart,
				end = vertical ? source.rowEnd : source.columnEnd;
			for (let place = from; place <= to; place++) {
				if (place >= start && place <= end) continue;
				const k = place - start;
				const r = vertical ? place : source.rowStart + line,
					c = vertical ? source.columnStart + line : place;
				if (r >= OS_SHEET_MAX_ROWS) break;
				if (hiddenRows?.has(r)) continue;
				while (rows.length <= r) rows.push([]);
				const row = rows[r]!;
				while (row.length <= c) row.push(null);
				const copyFrom = at(mod(k, along));
				if (series) {
					const value = series(k);
					row[c] =
						value === null
							? null
							: {
									...(copyFrom ?? emptyCell()),
									input: value,
									value:
										value !== "" && Number.isFinite(Number(value))
											? Number(value)
											: value,
								};
					continue;
				}
				if (!copyFrom || !copyFrom.input) {
					row[c] = copyFrom?.format
						? { ...emptyCell(), format: copyFrom.format }
						: null;
					continue;
				}
				const offset = k - mod(k, along);
				row[c] = {
					...copyFrom,
					input: offsetFormula(
						copyFrom.input,
						vertical ? offset : 0,
						vertical ? 0 : offset,
					),
				};
			}
		}
		return { ...sheet, rows };
	});
}
