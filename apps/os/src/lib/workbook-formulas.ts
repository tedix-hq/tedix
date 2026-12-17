import type {
	OsSheetCell,
	OsWorkbook,
	OsWorkbookCell,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { Parser, type FormulaCoordinate } from "hot-formula-parser";

import { osSpreadsheetLocale } from "./format";
import {
	spreadsheetSerial,
	formatWorkbookNumber,
	type WorkbookNumberContext,
} from "@tedix/api-contract/utils/workbook-number-format";
import {
	registerWorkbookFunctions,
	parseWorkbookExpression,
} from "./workbook-custom-functions";
import {
	parseWorkbookRange,
	refreshOsWorkbookPivots,
	workbookRangeText,
} from "@tedix/api-contract/utils/os-workbook-pivot";

type FormulaValue = OsSheetCell | Error;

function literalValue(input: string): OsSheetCell {
	const trimmed = input.trim();
	if (!trimmed) return null;
	if (trimmed.toLowerCase() === "true") return true;
	if (trimmed.toLowerCase() === "false") return false;
	const numeric = Number(trimmed);
	return Number.isFinite(numeric) ? numeric : input;
}

function formulaLiteralValue(input: string): OsSheetCell {
	const trimmed = input.trim();
	if (!trimmed) return null;
	if (trimmed.toLowerCase() === "true") return true;
	if (trimmed.toLowerCase() === "false") return false;
	if (
		!/^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?%?$/i.test(
			trimmed,
		)
	)
		return input;
	const percent = trimmed.endsWith("%");
	const numeric = Number(trimmed.replaceAll(",", "").replace(/%$/, ""));
	return Number.isFinite(numeric) ? numeric / (percent ? 100 : 1) : input;
}

function scalarResult(value: unknown): OsSheetCell {
	if (value === null || value === undefined) return null;
	if (typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number")
		return Number.isFinite(value) ? value : "#NUM!";
	if (value instanceof Error) return value.message;
	if (value instanceof Date)
		return spreadsheetSerial(
			new Date(value.getTime() - value.getTimezoneOffset() * 60000),
		);
	return String(value);
}

function cellAt(
	sheet: OsWorkbookSheet,
	rowIndex: number,
	columnIndex: number,
): OsWorkbookCell | null {
	return sheet.rows[rowIndex]?.[columnIndex] ?? null;
}

function sheetByName(
	workbook: OsWorkbook,
	name: string,
): OsWorkbookSheet | null {
	const normalized = name.trim().toLocaleLowerCase();
	return (
		workbook.sheets.find(
			(sheet) => sheet.name.toLocaleLowerCase() === normalized,
		) ?? null
	);
}

function columnIndex(label: string): number {
	let result = 0;
	for (const character of label.replaceAll("$", "").toUpperCase()) {
		result = result * 26 + (character.charCodeAt(0) - 64);
	}
	return result - 1;
}

function coordinateValue(
	coordinate: FormulaCoordinate,
	evaluate: (rowIndex: number, columnIndex: number) => FormulaValue,
): unknown {
	return evaluate(coordinate.row.index, coordinate.column.index);
}

function rangeValue(
	start: FormulaCoordinate,
	end: FormulaCoordinate,
	evaluate: (rowIndex: number, columnIndex: number) => FormulaValue,
): FormulaValue[][] {
	const rows: FormulaValue[][] = [];
	for (let row = start.row.index; row <= end.row.index; row += 1) {
		const values: FormulaValue[] = [];
		for (
			let column = start.column.index;
			column <= end.column.index;
			column += 1
		) {
			values.push(evaluate(row, column));
		}
		rows.push(values);
	}
	return rows;
}

const CROSS_SHEET_RANGE =
	/(?:'([^']+)'|([A-Za-z_][A-Za-z0-9_ ]*))!\$?([A-Z]+)\$?(\d+):\$?([A-Z]+)\$?(\d+)/g;
const CROSS_SHEET_CELL =
	/(?:'([^']+)'|([A-Za-z_][A-Za-z0-9_ ]*))!\$?([A-Z]+)\$?(\d+)/g;

/**
 * Recalculate every formula without `eval`. Formula.js supplies the Excel
 * function inventory; hooks resolve A1/range references recursively and a
 * small preprocessor maps cross-sheet references to parser variables.
 */
function evaluateWorkbookPass(workbook: OsWorkbook): OsWorkbook {
	const memo = new Map<string, FormulaValue>();
	const evaluating = new Set<string>();

	const evaluateCell = (
		sheet: OsWorkbookSheet,
		rowIndex: number,
		columnIndex_: number,
	): FormulaValue => {
		const key = `${sheet.id}:${rowIndex}:${columnIndex_}`;
		const cached = memo.get(key);
		if (cached !== undefined || memo.has(key)) return cached ?? null;
		if (evaluating.has(key)) return new Error("#CYCLE!");
		evaluating.add(key);
		const cell = cellAt(sheet, rowIndex, columnIndex_);
		const input = cell?.input ?? "";
		if (!input.startsWith("=") || cell?.format?.numberFormat === "text") {
			const value =
				cell?.format?.numberFormat === "text"
					? input
					: formulaLiteralValue(input);
			memo.set(key, value);
			evaluating.delete(key);
			return value;
		}

		const parser = new Parser();
		registerWorkbookFunctions(parser);
		parser.on("callCellValue", (coordinate, done) => {
			done(
				coordinateValue(coordinate, (row, column) =>
					evaluateCell(sheet, row, column),
				),
			);
		});
		parser.on("callRangeValue", (start, end, done) => {
			done(
				rangeValue(start, end, (row, column) =>
					evaluateCell(sheet, row, column),
				),
			);
		});

		let expression = input.slice(1);
		let variableIndex = 0;
		expression = expression.replace(
			CROSS_SHEET_RANGE,
			(
				_match,
				quotedName,
				plainName,
				startColumn,
				startRow,
				endColumn,
				endRow,
			) => {
				const variable = `TEDIX_RANGE_${variableIndex++}`;
				const target = sheetByName(workbook, quotedName ?? plainName ?? "");
				const values: FormulaValue[][] = [];
				if (target) {
					for (let row = Number(startRow) - 1; row < Number(endRow); row += 1) {
						const cells: FormulaValue[] = [];
						for (
							let column = columnIndex(startColumn);
							column <= columnIndex(endColumn);
							column += 1
						) {
							cells.push(evaluateCell(target, row, column));
						}
						values.push(cells);
					}
				}
				parser.setVariable(variable, values);
				return variable;
			},
		);
		expression = expression.replace(
			CROSS_SHEET_CELL,
			(_match, quotedName, plainName, column, row) => {
				const variable = `TEDIX_CELL_${variableIndex++}`;
				const target = sheetByName(workbook, quotedName ?? plainName ?? "");
				parser.setVariable(
					variable,
					target
						? evaluateCell(target, Number(row) - 1, columnIndex(column))
						: new Error("#REF!"),
				);
				return variable;
			},
		);

		const parsed = parseWorkbookExpression(parser, expression);
		const value = parsed instanceof Error ? parsed : scalarResult(parsed);
		memo.set(key, value);
		evaluating.delete(key);
		return value;
	};

	return {
		...workbook,
		sheets: workbook.sheets.map((sheet) => ({
			...sheet,
			rows: sheet.rows.map((row, rowIndex) =>
				row.map((current, columnIndex_) => {
					if (!current) return null;
					const value =
						current.input.startsWith("=") &&
						current.format?.numberFormat !== "text"
							? evaluateCell(sheet, rowIndex, columnIndex_)
							: current.format?.numberFormat === "text"
								? current.input
								: literalValue(current.input);
					return {
						...current,
						value: scalarResult(value),
					};
				}),
			),
		})),
	};
}

export function evaluateWorkbook(workbook: OsWorkbook): OsWorkbook {
	let current = workbook;
	const pivotCount = workbook.sheets.filter((sheet) => sheet.pivot).length;
	for (let pass = 0; pass <= pivotCount; pass += 1) {
		const evaluated = evaluateWorkbookPass(current);
		const refreshed = refreshOsWorkbookPivots(evaluated);
		if (refreshed === evaluated) return evaluated;
		current = refreshed;
	}
	return evaluateWorkbookPass(current);
}

export function formatWorkbookValue(
	cell: OsWorkbookCell | null,
	context: WorkbookNumberContext = {},
): string {
	return formatWorkbookNumber(cell, {
		...context,
		locale: context.locale ?? osSpreadsheetLocale(),
	});
}

export function columnLabel(index: number): string {
	let label = "";
	for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26))
		label = String.fromCharCode(65 + ((n - 1) % 26)) + label;
	return label;
}
export function changeSheet(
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
export function emptyCell(): OsWorkbookCell {
	return { input: "", value: null };
}
export function sheetName(prefix: string): string {
	const name = prefix.slice(0, -1);
	return name.startsWith("'") ? name.slice(1, -1).replaceAll("''", "'") : name;
}

// Match whole references, leaving formula strings and identifiers such as LOG10 alone.
export const REFERENCE =
	/("(?:[^"]|"")*")|(?<![\w.])((?:'(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?(\$?[A-Za-z]{1,3}\$?[1-9]\d*)(?::(\$?[A-Za-z]{1,3}\$?[1-9]\d*))?(?![\w.(])/g;
export function rewriteFormula(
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

export function rewriteWorkbookRange(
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
