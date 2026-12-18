import { OS_SHEET_MAX_ROWS } from "@tedix/api-contract/utils/os-output-limits";
import type {
	OsWorkbook,
	OsWorkbookCell,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { compareSortValues } from "./sheet-grid";
import {
	changeSheet,
	columnLabel,
	emptyCell,
	offsetFormula,
} from "./workbook-references";
import type { WorkbookRange } from "./workbook-structure";

/** Expand a one-column sort to the table bounded by empty rows and columns. */
function tableSortRange(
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

export function sortRange(
	workbook: OsWorkbook,
	sheetId: string,
	range: WorkbookRange,
	column: number,
	direction: "ascending" | "descending",
	hasHeader = false,
): OsWorkbook {
	return changeSheet(workbook, sheetId, (sheet) => {
		range = tableSortRange(sheet, range);
		const start = range.rowStart + (hasHeader ? 1 : 0);
		const source = sheet.rows
			.slice(start, range.rowEnd + 1)
			.map((row) => row.slice(range.columnStart, range.columnEnd + 1));
		const key = column - range.columnStart;
		const empty = (row: (OsWorkbookCell | null)[]) =>
			row.every((cell) => !cell?.input.trim());
		source.sort((a, b) => {
			if (empty(a) !== empty(b)) return empty(a) ? 1 : -1;
			const av = a[key]?.value ?? a[key]?.input ?? "",
				bv = b[key]?.value ?? b[key]?.input ?? "";
			if (av === "" || bv === "") return av === bv ? 0 : av === "" ? 1 : -1;
			return (
				(typeof av === "number" && typeof bv === "number"
					? av - bv
					: String(av).localeCompare(String(bv), undefined, {
							numeric: true,
						})) * (direction === "ascending" ? 1 : -1)
			);
		});
		return {
			...sheet,
			rows: sheet.rows.map((row, i) =>
				i < start || i > range.rowEnd
					? row
					: row.map((cell, col) =>
							col < range.columnStart || col > range.columnEnd
								? cell
								: (source[i - start]?.[col - range.columnStart] ?? null),
						),
			),
		};
	});
}

export function autoSum(
	workbook: OsWorkbook,
	sheetId: string,
	range: WorkbookRange,
): OsWorkbook {
	return changeSheet(workbook, sheetId, (sheet) => {
		const rows = sheet.rows.map((row) => [...row]);
		const numeric = (r: number, c: number) =>
			typeof rows[r]?.[c]?.value === "number";
		const put = (
			r: number,
			c: number,
			fromR: number,
			fromC: number,
			toR: number,
			toC: number,
		) => {
			if (r >= OS_SHEET_MAX_ROWS) return;
			while (rows.length <= r) rows.push(sheet.columns.map(emptyCell));
			rows[r]![c] = {
				...(rows[r]?.[c] ?? emptyCell()),
				input: `=SUM(${columnLabel(fromC)}${fromR + 1}:${columnLabel(toC)}${toR + 1})`,
			};
		};
		if (
			range.rowStart === range.rowEnd &&
			range.columnStart === range.columnEnd
		) {
			const r = range.rowStart,
				c = range.columnStart;
			let top = r - 1;
			while (top >= 0 && numeric(top, c)) top--;
			if (top < r - 1) put(r, c, top + 1, c, r - 1, c);
			else {
				let left = c - 1;
				while (left >= 0 && numeric(r, left)) left--;
				if (left < c - 1) put(r, c, r, left + 1, r, c - 1);
			}
		} else {
			for (let c = range.columnStart; c <= range.columnEnd; c++) {
				let top = range.rowStart;
				while (top <= range.rowEnd && !numeric(top, c)) top++;
				if (top <= range.rowEnd)
					put(range.rowEnd + 1, c, top, c, range.rowEnd, c);
			}
		}
		return { ...sheet, rows };
	});
}

/**
 * Fill a range from its first row (down) or first column (right): inputs and
 * formats copy across, formulas keep pointing at the same relative cells.
 */
export function fillRange(
	workbook: OsWorkbook,
	sheetId: string,
	range: WorkbookRange,
	direction: "down" | "right",
): OsWorkbook {
	return changeSheet(workbook, sheetId, (sheet) => {
		const rows = sheet.rows.map((row) => [...row]);
		for (let r = range.rowStart; r <= range.rowEnd; r++) {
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

/**
 * The series a drag-fill continues along one line of the source, as
 * spreadsheets do: two or more plain numbers continue their trend (least
 * squares, so 1, 3, 4 works too) and text ending in a number counts on
 * ("Item 1" → "Item 2"; with several, by their common step, keeping zero
 * padding). Anything else, a formula, a blank, or a lone or formatted number,
 * is copied instead (undefined). `at(k)` is the value k places from the
 * line's first source cell; null leaves the cell empty.
 */
export function fillSeries(
	values: string[],
): ((k: number) => string | null) | undefined {
	if (values.some((value) => value === "" || value.startsWith("=")))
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
 * empty source cell clears its target.
 */
export function dragFill(
	workbook: OsWorkbook,
	sheetId: string,
	source: WorkbookRange,
	target: WorkbookRange,
): OsWorkbook {
	return changeSheet(workbook, sheetId, (sheet) => {
		const rows = sheet.rows.map((row) => [...row]);
		const vertical =
			target.rowStart !== source.rowStart || target.rowEnd !== source.rowEnd;
		const height = source.rowEnd - source.rowStart + 1,
			width = source.columnEnd - source.columnStart + 1;
		const mod = (value: number, size: number) => ((value % size) + size) % size;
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

/**
 * Sort a filter's table rows by one column, or back to their original order
 * (`direction` null). Whole rows move across the table's columns, and the
 * filter remembers where each began and how it is sorted.
 */
export function sortFilter(
	workbook: OsWorkbook,
	sheetId: string,
	column: number,
	direction: "asc" | "desc" | null,
): OsWorkbook {
	return changeSheet(workbook, sheetId, (sheet) => {
		const filter = sheet.filter;
		if (!filter) return sheet;
		const end = Math.min(filter.endRow, sheet.rows.length - 1);
		const listed = filter.columns.length
			? filter.columns
			: sheet.columns.map((_, index) => index);
		const first = Math.min(...listed),
			last = Math.max(...listed);
		const count = Math.max(0, end - filter.row);
		const baseline =
			filter.rowOrder.length === count
				? filter.rowOrder
				: Array.from({ length: count }, (_, index) => filter.row + 1 + index);
		const entries = Array.from({ length: count }, (_, index) => {
			const row = filter.row + 1 + index;
			return {
				cells: (sheet.rows[row] ?? []).slice(first, last + 1),
				origin: baseline[index]!,
				key:
					sheet.rows[row]?.[column]?.value ??
					sheet.rows[row]?.[column]?.input ??
					"",
			};
		});
		entries.sort((a, b) =>
			direction === null
				? a.origin - b.origin
				: compareSortValues(a.key, b.key, direction === "asc"),
		);
		const rows = sheet.rows.map((line, row) => {
			if (row <= filter.row || row > end) return line;
			const moved = entries[row - filter.row - 1]!.cells;
			const next = [...line];
			for (let col = first; col <= last; col++)
				next[col] = moved[col - first] ?? null;
			return next;
		});
		return {
			...sheet,
			rows,
			filter: {
				...filter,
				rowOrder: entries.map((entry) => entry.origin),
				sort: direction === null ? null : { column, direction },
			},
		};
	});
}
