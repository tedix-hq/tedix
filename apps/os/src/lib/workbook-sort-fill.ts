import { OS_SHEET_MAX_ROWS } from "@tedix/api-contract/utils/os-output-limits";
import { subtractChoiceRange } from "@tedix/api-contract/utils/sheet-choice-lists";
import type {
	OsWorkbook,
	OsWorkbookCell,
	OsWorkbookChoiceList,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { compareSortValues } from "./sheet-grid";
import { changeSheet, columnLabel, emptyCell } from "./workbook-references";
import type { WorkbookRange } from "./workbook-structure";

export { dragFill, fillRange, fillSeries } from "./workbook-fill";

/** Sorting must not move the contents of a manually hidden row into view. */
function sortVisibleRows<T extends { row: number }>(
	entries: T[],
	hiddenRows: OsWorkbookSheet["hiddenRows"],
	compare: (left: T, right: T) => number,
): T[] {
	if (!hiddenRows?.length) return entries.sort(compare);
	const hidden = new Set(hiddenRows);
	const visible = entries.filter(({ row }) => !hidden.has(row)).sort(compare);
	let index = 0;
	return entries.map((entry) =>
		hidden.has(entry.row) ? entry : visible[index++]!,
	);
}

/** The sorted part of each list follows the cells; the rest stays in place. */
function sortedChoiceLists(
	lists: OsWorkbookChoiceList[] | undefined,
	range: WorkbookRange,
	sourceRows: number[],
) {
	return lists?.flatMap((list) => {
		const from = list.range;
		const columnStart = Math.max(from.columnStart, range.columnStart);
		const columnEnd = Math.min(from.columnEnd, range.columnEnd);
		if (
			columnStart > columnEnd ||
			from.rowEnd < range.rowStart ||
			from.rowStart > range.rowEnd
		)
			return [list];
		const parts = subtractChoiceRange(from, range);
		let run: WorkbookRange | undefined;
		for (const [index, source] of sourceRows.entries()) {
			if (source < from.rowStart || source > from.rowEnd) {
				run = undefined;
				continue;
			}
			const row = range.rowStart + index;
			if (run) run.rowEnd = row;
			else {
				run = { rowStart: row, rowEnd: row, columnStart, columnEnd };
				parts.push(run);
			}
		}
		return parts.map((part) => ({ range: part, choices: list.choices }));
	});
}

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
		const entries = sheet.rows
			.slice(start, range.rowEnd + 1)
			.map((row, index) => ({
				cells: row.slice(range.columnStart, range.columnEnd + 1),
				row: start + index,
			}));
		const key = column - range.columnStart;
		const empty = (row: (OsWorkbookCell | null)[]) =>
			row.every((cell) => !cell?.input.trim());
		const source = sortVisibleRows(
			entries,
			sheet.hiddenRows,
			({ cells: a }, { cells: b }) => {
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
			},
		);
		return {
			...sheet,
			...(sheet.choiceLists && source.length
				? {
						choiceLists: sortedChoiceLists(
							sheet.choiceLists,
							{ ...range, rowStart: start, rowEnd: start + source.length - 1 },
							source.map(({ row }) => row),
						),
					}
				: {}),
			rows: sheet.rows.map((row, i) => {
				const moved = source[i - start]?.cells;
				if (!moved) return row;
				const next = [...row];
				const end = Math.min(
					range.columnEnd + 1,
					Math.max(next.length, range.columnStart + moved.length),
				);
				for (let col = range.columnStart; col < end; col++)
					next[col] = moved[col - range.columnStart] ?? null;
				return next;
			}),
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
		const source = Array.from({ length: count }, (_, index) => {
			const row = filter.row + 1 + index;
			return {
				cells: (sheet.rows[row] ?? []).slice(first, last + 1),
				row,
				origin: baseline[index]!,
				key:
					sheet.rows[row]?.[column]?.value ??
					sheet.rows[row]?.[column]?.input ??
					"",
			};
		});
		const entries = sortVisibleRows(source, sheet.hiddenRows, (a, b) =>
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
			...(sheet.choiceLists && count
				? {
						choiceLists: sortedChoiceLists(
							sheet.choiceLists,
							{
								rowStart: filter.row + 1,
								rowEnd: end,
								columnStart: first,
								columnEnd: last,
							},
							entries.map(({ row }) => row),
						),
					}
				: {}),
			filter: {
				...filter,
				rowOrder: entries.map((entry) => entry.origin),
				sort: direction === null ? null : { column, direction },
			},
		};
	});
}
