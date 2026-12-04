import { compareSortValues } from "./sheet-grid";
import {
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import type {
	OsWorkbook,
	OsWorkbookCell,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-workspaces";
import {
	parseWorkbookRange,
	workbookRangeText,
} from "@tedix/api-contract/utils/os-workbook-pivot";

export interface WorkbookRange {
	rowStart: number;
	rowEnd: number;
	columnStart: number;
	columnEnd: number;
}
export const DEFAULT_ROW_HEIGHT = 28;
export const HEADER_HEIGHT = 32;
export const ROW_HEADER_WIDTH = 44;

export function columnLabel(index: number): string {
	let label = "";
	for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26))
		label = String.fromCharCode(65 + ((n - 1) % 26)) + label;
	return label;
}
function columnIndex(label: string): number {
	return (
		[...label.toUpperCase()].reduce(
			(n, char) => n * 26 + char.charCodeAt(0) - 64,
			0,
		) - 1
	);
}
function changeSheet(
	workbook: OsWorkbook,
	id: string,
	change: (sheet: OsWorkbookSheet) => OsWorkbookSheet,
): OsWorkbook {
	return {
		...workbook,
		sheets: workbook.sheets.map((sheet) =>
			sheet.id === id ? change(sheet) : sheet,
		),
	};
}
function emptyCell(): OsWorkbookCell {
	return { input: "", value: null };
}
function sheetName(prefix: string): string {
	const name = prefix.slice(0, -1);
	return name.startsWith("'") ? name.slice(1, -1).replaceAll("''", "'") : name;
}

// Match whole references, leaving formula strings and identifiers such as LOG10 alone.
const REFERENCE =
	/("(?:[^"]|"")*")|(?<![\w.])((?:'(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?(\$?[A-Za-z]{1,3}\$?[1-9]\d*)(?::(\$?[A-Za-z]{1,3}\$?[1-9]\d*))?(?![\w.(])/g;
function rewriteFormula(
	input: string,
	owner: OsWorkbookSheet,
	target: OsWorkbookSheet,
	axis: "row" | "column",
	at: number,
	count: number,
	remove: boolean,
): string {
	if (!input.startsWith("=")) return input;
	const parse = (ref: string) => {
		const [, absoluteColumn, column, absoluteRow, row] =
			/^(\$?)([A-Za-z]+)(\$?)(\d+)$/.exec(ref)!;
		return {
			absoluteColumn,
			column: columnIndex(column!),
			absoluteRow,
			row: Number(row) - 1,
		};
	};
	const render = (ref: ReturnType<typeof parse>, coordinate: number) => {
		const row = axis === "row" ? coordinate : ref.row;
		const column = axis === "column" ? coordinate : ref.column;
		return `${ref.absoluteColumn}${columnLabel(column)}${ref.absoluteRow}${row + 1}`;
	};
	return input.replace(
		REFERENCE,
		(
			whole,
			literal: string | undefined,
			prefix: string | undefined,
			first: string,
			last: string | undefined,
		) => {
			if (
				literal ||
				(prefix
					? sheetName(prefix).toLowerCase() !== target.name.toLowerCase()
					: owner.id !== target.id)
			)
				return whole;
			const a = parse(first);
			const b = last ? parse(last) : a;
			const start = a[axis],
				end = b[axis];
			const shift = (n: number) =>
				n < at ? n : remove ? (n >= at + count ? n - count : null) : n + count;
			if (!last) {
				const next = shift(start);
				return next === null ? "#REF!" : (prefix ?? "") + render(a, next);
			}
			const low = Math.min(start, end),
				high = Math.max(start, end);
			const remainingLow =
				remove && low >= at && low < at + count ? at + count : low;
			const remainingHigh =
				remove && high >= at && high < at + count ? at - 1 : high;
			if (remainingLow > remainingHigh) return "#REF!";
			const lo = shift(remainingLow)!,
				hi = shift(remainingHigh)!;
			return (
				(prefix ?? "") +
				render(a, start <= end ? lo : hi) +
				":" +
				render(b, start <= end ? hi : lo)
			);
		},
	);
}

function rewriteWorkbookRange(
	input: string,
	axis: "row" | "column",
	at: number,
	count: number,
	remove: boolean,
): string | null {
	const range = parseWorkbookRange(input);
	if (!range) return input;
	const start = axis === "row" ? range.rowStart : range.columnStart;
	const end = axis === "row" ? range.rowEnd : range.columnEnd;
	const shift = (coordinate: number) =>
		coordinate < at
			? coordinate
			: remove
				? coordinate >= at + count
					? coordinate - count
					: null
				: coordinate + count;
	if (start === end) {
		const next = shift(start);
		if (next === null) return null;
		return workbookRangeText({
			...range,
			...(axis === "row"
				? { rowStart: next, rowEnd: next }
				: { columnStart: next, columnEnd: next }),
		});
	}
	const low = Math.min(start, end);
	const high = Math.max(start, end);
	const remainingLow =
		remove && low >= at && low < at + count ? at + count : low;
	const remainingHigh =
		remove && high >= at && high < at + count ? at - 1 : high;
	if (remainingLow > remainingHigh) return null;
	const nextLow = shift(remainingLow);
	const nextHigh = shift(remainingHigh);
	if (nextLow === null || nextHigh === null) return null;
	return workbookRangeText({
		...range,
		...(axis === "row"
			? { rowStart: nextLow, rowEnd: nextHigh }
			: { columnStart: nextLow, columnEnd: nextHigh }),
	});
}

function structure(
	workbook: OsWorkbook,
	sheetId: string,
	axis: "row" | "column",
	at: number,
	count: number,
	remove: boolean,
): OsWorkbook {
	const sheet = workbook.sheets.find((item) => item.id === sheetId);
	if (!sheet) return workbook;
	const size = axis === "row" ? sheet.rows.length : sheet.columns.length;
	if (
		!Number.isInteger(at) ||
		!Number.isInteger(count) ||
		count < 1 ||
		at < 0 ||
		at > size ||
		(remove && (at + count > size || size - count < 1)) ||
		(!remove &&
			size + count >
				(axis === "row" ? OS_SHEET_MAX_ROWS : OS_SHEET_MAX_COLUMNS))
	)
		return workbook;
	const splice = <T>(items: T[], create: (index: number) => T): T[] => {
		const next = [...items];
		next.splice(
			at,
			remove ? count : 0,
			...(!remove ? Array.from({ length: count }, (_, i) => create(i)) : []),
		);
		return next;
	};
	const freeze = (n: number) =>
		remove ? n - Math.max(0, Math.min(count, n - at)) : at < n ? n + count : n;
	const next = changeSheet(workbook, sheetId, (current) =>
		axis === "row"
			? {
					...current,
					rows: splice(current.rows, () => current.columns.map(emptyCell)),
					...(current.rowHeights
						? {
								rowHeights: splice(
									current.rows.map(
										(_, i) => current.rowHeights?.[i] ?? DEFAULT_ROW_HEIGHT,
									),
									() => DEFAULT_ROW_HEIGHT,
								),
							}
						: {}),
					frozenRows: freeze(current.frozenRows),
				}
			: {
					...current,
					columns: splice(current.columns, (i) => ({
						id: `column-${crypto.randomUUID()}`,
						label: columnLabel(at + i),
						width: 120,
					})),
					rows: current.rows.map((row) =>
						splice(
							current.columns.map((_, i) => row[i] ?? null),
							emptyCell,
						),
					),
					frozenColumns: freeze(current.frozenColumns),
				},
	);
	return {
		...next,
		sheets: next.sheets.map((owner) => {
			const charts = owner.charts?.flatMap((chart) => {
				if (owner.id !== sheetId) return [chart];
				const range = rewriteWorkbookRange(
					chart.range,
					axis,
					at,
					count,
					remove,
				);
				return range ? [{ ...chart, range }] : [];
			});
			const pivotRange =
				owner.pivot?.sourceSheetId === sheetId
					? rewriteWorkbookRange(
							owner.pivot.sourceRange,
							axis,
							at,
							count,
							remove,
						)
					: owner.pivot?.sourceRange;
			return {
				...owner,
				...(charts ? { charts } : {}),
				...(owner.pivot && pivotRange
					? { pivot: { ...owner.pivot, sourceRange: pivotRange } }
					: owner.pivot
						? { pivot: undefined }
						: {}),
				rows: owner.rows.map((row) =>
					row.map((cell) =>
						cell
							? {
									...cell,
									input: rewriteFormula(
										cell.input,
										owner,
										sheet,
										axis,
										at,
										count,
										remove,
									),
								}
							: null,
					),
				),
			};
		}),
	};
}
export function insertRows(
	workbook: OsWorkbook,
	sheetId: string,
	at: number,
	count = 1,
): OsWorkbook {
	return structure(workbook, sheetId, "row", at, count, false);
}
export function deleteRows(
	workbook: OsWorkbook,
	sheetId: string,
	at: number,
	count = 1,
): OsWorkbook {
	return structure(workbook, sheetId, "row", at, count, true);
}
export function insertColumns(
	workbook: OsWorkbook,
	sheetId: string,
	at: number,
	count = 1,
): OsWorkbook {
	return structure(workbook, sheetId, "column", at, count, false);
}
export function deleteColumns(
	workbook: OsWorkbook,
	sheetId: string,
	at: number,
	count = 1,
): OsWorkbook {
	return structure(workbook, sheetId, "column", at, count, true);
}

export function resizeRow(
	workbook: OsWorkbook,
	sheetId: string,
	row: number,
	height: number,
): OsWorkbook {
	return changeSheet(workbook, sheetId, (sheet) => ({
		...sheet,
		rowHeights: sheet.rows.map((_, i) =>
			i === row
				? Math.round(Math.max(20, Math.min(600, height)))
				: (sheet.rowHeights?.[i] ?? DEFAULT_ROW_HEIGHT),
		),
	}));
}
export function resizeColumn(
	workbook: OsWorkbook,
	sheetId: string,
	column: number,
	width: number,
): OsWorkbook {
	return changeSheet(workbook, sheetId, (sheet) => ({
		...sheet,
		columns: sheet.columns.map((item, i) =>
			i === column
				? { ...item, width: Math.round(Math.max(36, Math.min(640, width))) }
				: item,
		),
	}));
}
export function freezePanes(
	workbook: OsWorkbook,
	sheetId: string,
	rows: number,
	columns: number,
): OsWorkbook {
	return changeSheet(workbook, sheetId, (sheet) => ({
		...sheet,
		frozenRows: Math.max(0, Math.min(sheet.rows.length, Math.trunc(rows))),
		frozenColumns: Math.max(
			0,
			Math.min(sheet.columns.length, Math.trunc(columns)),
		),
	}));
}
export function frozenCellStyle(
	sheet: OsWorkbookSheet,
	row: number,
	column: number,
): { position?: "sticky"; top?: number; left?: number; zIndex?: number } {
	const top =
		row < sheet.frozenRows
			? HEADER_HEIGHT +
				Array.from(
					{ length: row },
					(_, i) => sheet.rowHeights?.[i] ?? DEFAULT_ROW_HEIGHT,
				).reduce((a, b) => a + b, 0)
			: undefined;
	const left =
		column < sheet.frozenColumns
			? ROW_HEADER_WIDTH +
				sheet.columns
					.slice(0, column)
					.reduce((sum, item) => sum + item.width, 0)
			: undefined;
	return top !== undefined || left !== undefined
		? {
				position: "sticky",
				top,
				left,
				zIndex: top !== undefined && left !== undefined ? 4 : 2,
			}
		: {};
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
 * Move a formula's relative references by an offset, as copying it to another
 * cell does: `=B2*2` filled one row down is `=B3*2`, `$B$2` stays put, and a
 * reference pushed off the top or left edge becomes `#REF!`.
 */
export function offsetFormula(
	input: string,
	rowOffset: number,
	columnOffset: number,
): string {
	if (!input.startsWith("=")) return input;
	const move = (ref: string) => {
		const [, absoluteColumn, column, absoluteRow, row] =
			/^(\$?)([A-Za-z]+)(\$?)(\d+)$/.exec(ref)!;
		const nextColumn = absoluteColumn
			? columnIndex(column!)
			: columnIndex(column!) + columnOffset;
		const nextRow = absoluteRow ? Number(row) - 1 : Number(row) - 1 + rowOffset;
		if (nextColumn < 0 || nextRow < 0) return null;
		return `${absoluteColumn}${columnLabel(nextColumn)}${absoluteRow}${nextRow + 1}`;
	};
	return input.replace(
		REFERENCE,
		(
			whole,
			literal: string | undefined,
			prefix: string | undefined,
			first: string,
			last: string | undefined,
		) => {
			if (literal) return whole;
			const a = move(first);
			const b = last ? move(last) : a;
			if (a === null || b === null) return "#REF!";
			return `${prefix ?? ""}${a}${last ? `:${b}` : ""}`;
		},
	);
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

export function renameSheet(
	workbook: OsWorkbook,
	sheetId: string,
	name: string,
): OsWorkbook {
	const previous = workbook.sheets.find((sheet) => sheet.id === sheetId);
	const trimmed = name.trim().slice(0, 120);
	if (
		!previous ||
		!trimmed ||
		workbook.sheets.some(
			(sheet) =>
				sheet.id !== sheetId &&
				sheet.name.toLowerCase() === trimmed.toLowerCase(),
		)
	)
		return workbook;
	const prefix = `'${trimmed.replaceAll("'", "''")}'!`;
	return {
		...workbook,
		sheets: workbook.sheets.map((sheet) => ({
			...sheet,
			name: sheet.id === sheetId ? trimmed : sheet.name,
			rows: sheet.rows.map((row) =>
				row.map((cell) =>
					cell
						? {
								...cell,
								input: cell.input.startsWith("=")
									? cell.input.replace(REFERENCE, (whole, literal, qualifier) =>
											!literal &&
											qualifier &&
											sheetName(qualifier).toLowerCase() ===
												previous.name.toLowerCase()
												? prefix + whole.slice(qualifier.length)
												: whole,
										)
									: cell.input,
							}
						: null,
				),
			),
		})),
	};
}
export function duplicateSheet(
	workbook: OsWorkbook,
	sheetId: string,
	id = `sheet-${crypto.randomUUID()}`,
): OsWorkbook {
	const sheet = workbook.sheets.find((item) => item.id === sheetId);
	if (
		!sheet ||
		workbook.sheets.length >= 32 ||
		workbook.sheets.some((item) => item.id === id)
	)
		return workbook;
	let name = `${sheet.name.slice(0, 108)} copy`,
		suffix = 2;
	while (
		workbook.sheets.some(
			(item) => item.name.toLowerCase() === name.toLowerCase(),
		)
	)
		name = `${sheet.name.slice(0, 108)} copy ${suffix++}`;
	const copy = structuredClone(sheet);
	copy.id = id;
	copy.name = name;
	return {
		...workbook,
		activeSheetId: id,
		sheets: workbook.sheets.flatMap((item) =>
			item.id === sheetId ? [item, copy] : [item],
		),
	};
}
export function moveSheet(
	workbook: OsWorkbook,
	from: number,
	to: number,
): OsWorkbook {
	if (
		from === to ||
		to < 0 ||
		to >= workbook.sheets.length ||
		!workbook.sheets[from]
	)
		return workbook;
	const sheets = [...workbook.sheets];
	const [moved] = sheets.splice(from, 1);
	sheets.splice(to, 0, moved!);
	return { ...workbook, sheets };
}
export function deleteSheet(workbook: OsWorkbook, sheetId: string): OsWorkbook {
	const sheet = workbook.sheets.find((item) => item.id === sheetId);
	if (!sheet || workbook.sheets.length <= 1) return workbook;
	const sheets = workbook.sheets
		.filter((item) => item.id !== sheetId)
		.map((owner) => {
			const { pivot: _pivot, ...withoutPivot } = owner;
			return {
				...(owner.pivot?.sourceSheetId === sheetId ? withoutPivot : owner),
				rows: owner.rows.map((row) =>
					row.map((cell) =>
						cell?.input.startsWith("=")
							? {
									...cell,
									input: cell.input.replace(
										REFERENCE,
										(whole, literal, prefix) =>
											!literal &&
											prefix &&
											sheetName(prefix).toLowerCase() ===
												sheet.name.toLowerCase()
												? "#REF!"
												: whole,
									),
								}
							: cell,
					),
				),
			};
		});
	return {
		...workbook,
		sheets,
		activeSheetId:
			workbook.activeSheetId === sheetId
				? sheets[0]!.id
				: workbook.activeSheetId,
	};
}
