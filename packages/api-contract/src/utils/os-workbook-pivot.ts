import type {
	OsWorkbook,
	OsWorkbookCell,
	OsWorkbookPivot,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import type { PivotCountSelection } from "@tedix/api-contract/schemas/os-output-pivot-count";
import {
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import {
	FORMULA_RANGE_SEPARATOR,
	FORMULA_REFERENCE,
} from "@tedix/api-contract/utils/workbook-formula-references";

const MAX_PIVOT_SOURCE_CELLS = 200_000;
const MAX_PIVOT_OUTPUT_CELLS = 100_000;

export interface OsWorkbookCellRange {
	rowStart: number;
	rowEnd: number;
	columnStart: number;
	columnEnd: number;
}

// Match whole references, leaving formula strings and identifiers such as LOG10 alone.
export const CELL_REFERENCE =
	/("(?:[^"]|"")*")|(?<![\w.])((?:'(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?(\$?[A-Za-z]{1,3}\$?[1-9]\d*)(?::(\$?[A-Za-z]{1,3}\$?[1-9]\d*))?(?![\w.(])/g;

const columnNumber = (label: string) => {
	let value = 0;
	for (const character of label.toUpperCase())
		value = value * 26 + character.charCodeAt(0) - 64;
	return value - 1;
};

/** The letters over a column: A for the first, AA after Z. */
export const columnName = (index: number) => {
	let value = "";
	for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26))
		value = String.fromCharCode(65 + ((n - 1) % 26)) + value;
	return value;
};

/** Move relative A1 references when copying a formula to a different cell. */
export function offsetFormula(
	input: string,
	rowOffset: number,
	columnOffset: number,
): string {
	if (!input.startsWith("=")) return input;
	const move = (ref: string) => {
		const [, absoluteColumn, column, absoluteRow, row] =
			/^(?:(\$?)([A-Za-z]+))?(?:(\$?)(\d+))?$/.exec(ref)!;
		const nextColumn = column
			? columnNumber(column) + (absoluteColumn ? 0 : columnOffset)
			: undefined;
		const nextRow = row
			? Number(row) - 1 + (absoluteRow ? 0 : rowOffset)
			: undefined;
		if ((nextColumn ?? 0) < 0 || (nextRow ?? 0) < 0) return null;
		const columnText =
			nextColumn === undefined
				? ""
				: `${absoluteColumn}${columnName(nextColumn)}`;
		const rowText = nextRow === undefined ? "" : `${absoluteRow}${nextRow + 1}`;
		return columnText + rowText;
	};
	return input.replace(
		FORMULA_REFERENCE,
		(whole, prefix: string | undefined, address: string | undefined) => {
			if (!address) return whole;
			const endpoints = address.split(FORMULA_RANGE_SEPARATOR).map(move);
			if (endpoints.includes(null)) return "#REF!";
			return `${prefix ?? ""}${endpoints.join(":")}`;
		},
	);
}

export function workbookRangeText(range: OsWorkbookCellRange): string {
	const first = `${columnName(range.columnStart)}${range.rowStart + 1}`;
	const last = `${columnName(range.columnEnd)}${range.rowEnd + 1}`;
	return first === last ? first : `${first}:${last}`;
}

export function parseWorkbookRange(input: string): OsWorkbookCellRange | null {
	const match =
		/^\$?([A-Z]{1,3})\$?([1-9]\d*)(?::\$?([A-Z]{1,3})\$?([1-9]\d*))?$/i.exec(
			input.trim(),
		);
	if (!match) return null;
	const firstColumn = columnNumber(match[1]!);
	const firstRow = Number(match[2]) - 1;
	const secondColumn = columnNumber(match[3] ?? match[1]!);
	const secondRow = Number(match[4] ?? match[2]) - 1;
	if (
		firstColumn < 0 ||
		secondColumn < 0 ||
		firstColumn >= 702 ||
		secondColumn >= 702 ||
		firstRow >= 50_000 ||
		secondRow >= 50_000
	)
		return null;
	return {
		rowStart: Math.min(firstRow, secondRow),
		rowEnd: Math.max(firstRow, secondRow),
		columnStart: Math.min(firstColumn, secondColumn),
		columnEnd: Math.max(firstColumn, secondColumn),
	};
}

const display = (cell: OsWorkbookCell | null | undefined): string => {
	if (!cell || cell.value == null || cell.value === "") return "";
	if (typeof cell.value === "boolean") return cell.value ? "TRUE" : "FALSE";
	return String(cell.value);
};

/** Populated rows below the fixed range, within its source columns. */
export function omittedPivotRows(workbook: OsWorkbook, pivot: OsWorkbookPivot) {
	const source = workbook.sheets.find(({ id }) => id === pivot.sourceSheetId);
	const range = parseWorkbookRange(pivot.sourceRange);
	if (!source || !range) return;
	const groups: { first: number; last: number }[] = [];
	let count = 0;
	for (let index = range.rowEnd + 1; index < source.rows.length; index++) {
		const row = source.rows[index];
		if (
			!row?.some(
				(cell, column) =>
					column >= range.columnStart &&
					column <= range.columnEnd &&
					!!cell?.input,
			)
		)
			continue;
		count++;
		const last = groups.at(-1);
		if (last?.last === index - 1) last.last = index;
		else groups.push({ first: index, last: index });
	}
	if (!count) return;
	const extendedRange = workbookRangeText({
		...range,
		rowEnd: groups.at(-1)!.last,
	});
	return { source, groups, count, extendedRange };
}

function numericValue(cell: OsWorkbookCell | null | undefined): number | null {
	const value = cell?.value;
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value !== "string" || !value.trim()) return null;
	// Interpret numeric text for the aggregate without changing the source cell.
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function safeTextCell(value: string): OsWorkbookCell {
	return {
		input: value,
		value,
		format: { numberFormat: "text" },
	};
}

function pivotCell(value: string | number | null): OsWorkbookCell {
	if (typeof value === "number" && Number.isFinite(value))
		return { input: String(value), value };
	return safeTextCell(String(value ?? ""));
}

export function osWorkbookPivotFields(
	sheet: OsWorkbookSheet,
	range: OsWorkbookCellRange,
	firstRowHeaders = false,
) {
	const seen = new Map<string, number>();
	return sheet.columns
		.slice(range.columnStart, range.columnEnd + 1)
		.map((column, i) => {
			const index = range.columnStart + i;
			const base = column.label.trim() || `Column ${index + 1}`;
			const occurrence = (seen.get(base.toLowerCase()) ?? 0) + 1;
			seen.set(base.toLowerCase(), occurrence);
			const name = occurrence === 1 ? base : `${base} (${occurrence})`;
			const header = firstRowHeaders
				? display(sheet.rows[range.rowStart]?.[index]).trim()
				: "";
			return {
				id: column.id,
				name,
				label: (header || name).slice(0, 200),
				column: index,
			};
		});
}

interface PivotAggregate {
	count: number;
	numericCount: number;
	sum: number;
	min: number;
	max: number;
}

function emptyAggregate(): PivotAggregate {
	return { count: 0, numericCount: 0, sum: 0, min: Infinity, max: -Infinity };
}

function addAggregate(
	state: PivotAggregate,
	cell: OsWorkbookCell | null | undefined,
	mode: OsWorkbookPivot["aggregate"],
): boolean {
	if (mode === "count") {
		if (display(cell) === "") return false;
		state.count += 1;
		return true;
	}
	const value = numericValue(cell);
	if (value === null) return false;
	state.numericCount += 1;
	state.sum += value;
	state.min = Math.min(state.min, value);
	state.max = Math.max(state.max, value);
	return true;
}

function aggregateValue(
	state: PivotAggregate | undefined,
	mode: OsWorkbookPivot["aggregate"],
): number {
	if (!state) return 0;
	if (mode === "count") return state.count;
	if (!state.numericCount) return 0;
	switch (mode) {
		case "average":
			return state.sum / state.numericCount;
		case "min":
			return state.min;
		case "max":
			return state.max;
		default:
			return state.sum;
	}
}

const currencyCodes = new Set(Intl.supportedValuesOf("currency"));

function hasMixedCurrencies(label: string, keys: Set<string>): boolean {
	if (keys.size < 2) return false;
	const namedCurrencyField = /\bcurrenc(?:y|ies)\b/i.test(label);
	const currencies = new Set<string>();
	for (const key of keys) {
		if (key === "(Blank)") continue;
		const currency = key.trim();
		if (!namedCurrencyField && !currencyCodes.has(currency)) return false;
		if (currency) currencies.add(currency.toUpperCase());
	}
	return currencies.size > 1;
}

export function buildOsWorkbookPivotRows(
	workbook: OsWorkbook,
	pivot: OsWorkbookPivot,
): { columns: string[]; rows: Array<Array<OsWorkbookCell | null>> } | null {
	const result = buildPivot(workbook, pivot);
	return result && { columns: result.columns, rows: result.rows };
}

type CountContributor = { rowIndex: number; rowKey: string; columnKey: string };

function buildPivot(
	workbook: OsWorkbook,
	pivot: OsWorkbookPivot,
	contributors?: CountContributor[],
) {
	const source = workbook.sheets.find(
		(sheet) => sheet.id === pivot.sourceSheetId,
	);
	const range = parseWorkbookRange(pivot.sourceRange);
	if (
		!source ||
		!range ||
		(range.rowEnd - range.rowStart + 1) *
			(range.columnEnd - range.columnStart + 1) >
			MAX_PIVOT_SOURCE_CELLS
	)
		return null;
	const fields = osWorkbookPivotFields(source, range, pivot.firstRowHeaders);
	const key = pivot.fieldKey === "columnId" ? "id" : "name";
	const findField = (value: string) =>
		fields.find((field) => field[key] === value);
	const rowField = findField(pivot.rowField);
	const columnField = findField(pivot.columnField);
	const valueField = findField(pivot.valueField);
	const filterField = findField(pivot.filterField);
	if (
		!rowField ||
		!valueField ||
		(pivot.columnField && !columnField) ||
		(pivot.filterField && !filterField)
	)
		return null;
	const rowKeys = new Set<string>();
	const columnKeys = new Set<string>();
	const cellAggregates = new Map<string, PivotAggregate>();
	const rowTotals = new Map<string, PivotAggregate>();
	const columnTotals = new Map<string, PivotAggregate>();
	const grandTotal = emptyAggregate();
	const dataStart = range.rowStart + Number(pivot.firstRowHeaders === true);
	for (let rowIndex = dataStart; rowIndex <= range.rowEnd; rowIndex++) {
		const row = source.rows[rowIndex] ?? [];
		const rowKey = display(row[rowField.column]) || "(Blank)";
		const columnKey = columnField
			? display(row[columnField.column]) || "(Blank)"
			: "";
		const filterValue = filterField
			? display(row[filterField.column]) || "(Blank)"
			: "";
		if (
			filterField &&
			pivot.filterValues.length > 0 &&
			!pivot.filterValues.includes(filterValue)
		)
			continue;
		rowKeys.add(rowKey);
		if (columnField) columnKeys.add(columnKey);
		const key = JSON.stringify([rowKey, columnKey]);
		let cell = cellAggregates.get(key);
		if (!cell) cellAggregates.set(key, (cell = emptyAggregate()));
		const value = row[valueField.column];
		const contributed = addAggregate(cell, value, pivot.aggregate);
		if (contributors && contributed)
			contributors.push({ rowIndex, rowKey, columnKey });
		if (pivot.showRowTotals && columnField) {
			let total = rowTotals.get(rowKey);
			if (!total) rowTotals.set(rowKey, (total = emptyAggregate()));
			addAggregate(total, row[valueField.column], pivot.aggregate);
		}
		if (pivot.showColumnTotals) {
			if (columnField) {
				let total = columnTotals.get(columnKey);
				if (!total) columnTotals.set(columnKey, (total = emptyAggregate()));
				addAggregate(total, row[valueField.column], pivot.aggregate);
			}
			addAggregate(grandTotal, row[valueField.column], pivot.aggregate);
		}
	}
	const keepCurrenciesSeparate =
		pivot.aggregate !== "count" && !pivot.allowMixedCurrencyTotals;
	const mixedColumnCurrencies =
		keepCurrenciesSeparate &&
		!!columnField &&
		hasMixedCurrencies(columnField.label, columnKeys);
	const mixedRowCurrencies =
		keepCurrenciesSeparate && hasMixedCurrencies(rowField.label, rowKeys);
	const showRowTotals =
		!!columnField && pivot.showRowTotals && !mixedColumnCurrencies;
	const showColumnTotals = pivot.showColumnTotals && !mixedRowCurrencies;
	const sortedRows = [...rowKeys].sort((a, b) =>
		a.localeCompare(b, undefined, { numeric: true }),
	);
	const sortedColumns = columnField
		? [...columnKeys].sort((a, b) =>
				a.localeCompare(b, undefined, { numeric: true }),
			)
		: [pivot.aggregate[0]!.toUpperCase() + pivot.aggregate.slice(1)];
	const columns = [
		rowField.label,
		...sortedColumns,
		...(showRowTotals ? ["Grand Total"] : []),
	];
	const outputRows = sortedRows.length + Number(showColumnTotals);
	if (
		columns.length > OS_SHEET_MAX_COLUMNS ||
		outputRows > OS_SHEET_MAX_ROWS ||
		outputRows * columns.length > MAX_PIVOT_OUTPUT_CELLS
	)
		return null;
	const rows = sortedRows.map((rowKey) => {
		const rowCells = [pivotCell(rowKey)];
		for (const columnKey of sortedColumns)
			rowCells.push(
				pivotCell(
					aggregateValue(
						columnField
							? cellAggregates.get(JSON.stringify([rowKey, columnKey]))
							: cellAggregates.get(JSON.stringify([rowKey, ""])),
						pivot.aggregate,
					),
				),
			);
		if (showRowTotals)
			rowCells.push(
				pivotCell(aggregateValue(rowTotals.get(rowKey), pivot.aggregate)),
			);
		return rowCells;
	});
	if (showColumnTotals) {
		const totals = [
			pivotCell(mixedColumnCurrencies ? "Total by currency" : "Grand Total"),
			...sortedColumns.map((columnKey) =>
				pivotCell(
					aggregateValue(
						columnField ? columnTotals.get(columnKey) : grandTotal,
						pivot.aggregate,
					),
				),
			),
		];
		if (showRowTotals)
			totals.push(pivotCell(aggregateValue(grandTotal, pivot.aggregate)));
		rows.push(totals);
	}
	return { columns, rows, sortedRows, sortedColumns, source, range, fields };
}

/** Resolve one displayed count against the source cells in the same workbook. */
export function readOsWorkbookPivotCount(
	workbook: OsWorkbook,
	{ sheetId, row, column, offset }: PivotCountSelection,
) {
	const sheet = workbook.sheets.find((item) => item.id === sheetId);
	if (sheet?.pivot?.aggregate !== "count" || column < 1) return null;
	const contributors: CountContributor[] = [];
	const result = buildPivot(workbook, sheet.pivot, contributors);
	const count = result?.rows[row]?.[column]?.value;
	if (!result || typeof count !== "number") return null;

	const { sortedRows, sortedColumns, source, range, fields } = result;
	const rowKey = sortedRows[row];
	const columnKey = sheet.pivot.columnField
		? sortedColumns[column - 1]
		: undefined;
	const pageSize = Math.min(25, Math.floor(2000 / fields.length));
	const rows = contributors
		.filter(
			(item) =>
				(rowKey === undefined || item.rowKey === rowKey) &&
				(columnKey === undefined || item.columnKey === columnKey),
		)
		.slice(offset, offset + pageSize)
		.map(({ rowIndex }) => ({
			rowNumber: rowIndex + 1,
			values: fields.map(
				({ column }) => source.rows[rowIndex]?.[column]?.value ?? null,
			),
		}));

	return {
		count,
		rowLabel: String(result.rows[row]![0]!.value),
		columnLabel: result.columns[column]!,
		sourceSheetId: source.id,
		sourceSheetName: source.name,
		sourceRange: workbookRangeText(range),
		columns: fields.map(({ label, column }) => ({
			label,
			address: columnName(column),
		})),
		rows,
		nextOffset: offset + pageSize < count ? offset + pageSize : null,
	};
}

export function refreshOsWorkbookPivots(workbook: OsWorkbook): OsWorkbook {
	let changed = false;
	const sheets = workbook.sheets.map((sheet) => {
		if (!sheet.pivot) return sheet;
		const result = buildOsWorkbookPivotRows(workbook, sheet.pivot);
		if (!result) return sheet;
		const columns = result.columns.map((label, index) => ({
			id: `pivot-${index}`,
			label,
			width: sheet.columns[index]?.width ?? 120,
		}));
		const sameColumns =
			sheet.columns.length === columns.length &&
			sheet.columns.every(
				(column, index) =>
					column.id === columns[index]?.id &&
					column.label === columns[index]?.label &&
					column.width === columns[index]?.width,
			);
		const sameRows =
			sheet.rows.length === result.rows.length &&
			sheet.rows.every((row, rowIndex) => {
				const next = result.rows[rowIndex];
				return (
					!!next &&
					row.length === next.length &&
					row.every(
						(cell, columnIndex) =>
							cell?.input === next[columnIndex]?.input &&
							cell?.value === next[columnIndex]?.value &&
							JSON.stringify(cell?.format) ===
								JSON.stringify(next[columnIndex]?.format),
					)
				);
			});
		if (sameColumns && sameRows) return sheet;
		changed = true;
		return {
			...sheet,
			columns,
			rows: result.rows,
		};
	});
	return changed ? { ...workbook, sheets } : workbook;
}
