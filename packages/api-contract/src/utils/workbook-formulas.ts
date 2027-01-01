/// <reference path="../types/hot-formula-parser.d.ts" />

import type {
	OsSheetCell,
	OsWorkbook,
	OsWorkbookCell,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { Parser, type FormulaCoordinate } from "hot-formula-parser";

import {
	dateFunctionFormat,
	FormattedFormulaNumber,
	formulaOperand,
	type FormulaValueFormat,
} from "./workbook-date-formulas";
import {
	spreadsheetSerial,
	workbookDateInputSerial,
	workbookDurationInputSerial,
} from "./workbook-number-format";
import { refreshOsWorkbookPivots } from "./os-workbook-pivot";
import { registerWorkbookFunctions } from "./workbook-custom-functions";
import { isWorkbookLinkFormula, validWorkbookLink } from "./workbook-links";
import { TEXT_FORMULA } from "./workbook-date-text-functions";
import { parseWorkbookExpression } from "./workbook-expression";
import { calledFunctions } from "./excel-function-names";
import { rowIsFiltered } from "./workbook-filter";
import {
	FORMULA_BOUNDED_REFERENCE,
	FORMULA_COLUMN_ENDPOINT,
	FORMULA_RANGE_SEPARATOR,
	FORMULA_REFERENCE,
	FORMULA_ROW_ENDPOINT,
} from "./workbook-formula-references";
import { choicesAt } from "@tedix/api-contract/utils/sheet-choice-lists";
import {
	isFormulaCell,
	literalCellValue,
} from "@tedix/api-contract/utils/workbook-literals";

type FormulaValue = OsSheetCell | Error | FormattedFormulaNumber;

function withCellNumberFormat(
	value: FormulaValue,
	format: OsWorkbookCell["format"],
): FormulaValue {
	const kind = format?.numberFormat;
	if (!kind || kind === "automatic") {
		if (!(value instanceof FormattedFormulaNumber)) return value;
		// A reference starts with the finished cell's type, not its intermediate counts.
		return value.format
			? new FormattedFormulaNumber(value.value, value.format)
			: value.value;
	}
	const number = value instanceof FormattedFormulaNumber ? value.value : value;
	return typeof number === "number" &&
		(kind === "date" || kind === "datetime" || kind === "duration")
		? new FormattedFormulaNumber(number, kind)
		: number;
}

function computedFormat(
	cell: OsWorkbookCell,
	value: FormulaValue,
): FormulaValueFormat | undefined {
	if (
		!(value instanceof FormattedFormulaNumber) ||
		!isFormulaCell(cell) ||
		(cell.format?.numberFormat ?? "automatic") !== "automatic"
	)
		return undefined;
	return value.format === "date" && !Number.isInteger(value.value)
		? "datetime"
		: value.format;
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
	if (value instanceof FormattedFormulaNumber) return value.value;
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

function coordinateValue(
	coordinate: FormulaCoordinate,
	evaluate: (rowIndex: number, columnIndex: number) => FormulaValue,
): unknown {
	return evaluate(coordinate.row.index, coordinate.column.index);
}

function rangeValue(
	sheet: OsWorkbookSheet,
	startRow: number,
	startColumn: number,
	endRow: number,
	endColumn: number,
	evaluate: (
		sheet: OsWorkbookSheet,
		rowIndex: number,
		columnIndex: number,
	) => FormulaValue,
): FormulaValue[][] {
	const lastRow = Math.min(endRow, sheet.rows.length - 1);
	const lastColumn = Math.min(endColumn, sheet.columns.length - 1);
	const rows: FormulaValue[][] = [];
	for (let row = startRow; row <= lastRow; row += 1) {
		const values: FormulaValue[] = [];
		for (let column = startColumn; column <= lastColumn; column += 1) {
			values.push(evaluate(sheet, row, column));
		}
		rows.push(values);
	}
	return rows;
}

type Reference = {
	sheet: OsWorkbookSheet | null;
	range: ReturnType<typeof formulaRange>;
	single: boolean;
};

function hasSubtotal(cell: OsWorkbookCell): boolean {
	return (
		isFormulaCell(cell) &&
		/\bSUBTOTAL\s*\(/i.test(cell.input) &&
		calledFunctions(cell.input).includes("SUBTOTAL")
	);
}

function columnIndex(label: string): number {
	let result = 0;
	for (const character of label) {
		result = result * 26 + (character.charCodeAt(0) - 64);
	}
	return result - 1;
}

// Excel references can extend past Tedix's grid. The range readers clip them
// to the used rows and columns before iterating.
function formulaRange(address: string) {
	const [start = "", end, extra] = address
		.toUpperCase()
		.split(FORMULA_RANGE_SEPARATOR);
	if (extra !== undefined) return null;
	const index = (value: string) => Number(value.replace("$", "")) - 1;
	if (
		end !== undefined &&
		FORMULA_ROW_ENDPOINT.test(start) &&
		FORMULA_ROW_ENDPOINT.test(end)
	) {
		return {
			rowStart: Math.min(index(start), index(end)),
			rowEnd: Math.max(index(start), index(end)),
			columnStart: 0,
			columnEnd: Infinity,
		};
	}
	const first = FORMULA_COLUMN_ENDPOINT.exec(start);
	const last = end === undefined ? first : FORMULA_COLUMN_ENDPOINT.exec(end);
	if (!first || !last || (!first[2] && end === undefined)) return null;
	const firstColumn = columnIndex(first[1]!.replace("$", ""));
	const lastColumn = columnIndex(last[1]!.replace("$", ""));
	const firstRow = first[2] ? index(first[2]) : 0;
	const lastRow = last[2] ? index(last[2]) : Infinity;
	return {
		rowStart: Math.min(firstRow, lastRow),
		rowEnd: Math.max(firstRow, lastRow),
		columnStart: Math.min(firstColumn, lastColumn),
		columnEnd: Math.max(firstColumn, lastColumn),
	};
}

/**
 * Recalculate every formula without `eval`. Formula.js supplies the Excel
 * function inventory; hooks resolve A1/range references recursively and a
 * small preprocessor maps cross-sheet and unbounded references to parser variables.
 */
function evaluateWorkbookPass(
	workbook: OsWorkbook,
	refreshSavedCaches = false,
): OsWorkbook {
	const memo = new Map<string, FormulaValue>();
	const destinations = new Map<string, string>();
	const evaluating = new Set<string>();
	const filters = new Map<string, (row: number) => boolean>();
	const manualRows = new Map(
		workbook.sheets.map((sheet) => [sheet.id, new Set(sheet.hiddenRows)]),
	);
	// The parser knows no circular error and turns it into a general one.
	let circular = 0;

	const displayedValue = (
		sheet: OsWorkbookSheet,
		cell: OsWorkbookCell,
		row: number,
		column: number,
	) =>
		isFormulaCell(cell)
			? evaluateCell(sheet, row, column)
			: choicesAt(sheet, row, column)?.includes(cell.input)
				? cell.input
				: literalCellValue(cell);

	const isFiltered = (sheet: OsWorkbookSheet, row: number): boolean => {
		let filter = filters.get(sheet.id);
		if (!filter) {
			const results = new Map<number, boolean>();
			const matches = rowIsFiltered(sheet, (r, c) => {
				const cell = cellAt(sheet, r, c);
				if (!cell) return cell;
				const value = displayedValue(sheet, cell, r, c);
				return {
					...cell,
					value: scalarResult(value),
					valueFormat: computedFormat(cell, value),
				};
			});
			filter = (index) => {
				const found = results.get(index);
				if (found !== undefined) return found;
				const hidden = matches(index);
				results.set(index, hidden);
				return hidden;
			};
			filters.set(sheet.id, filter);
		}
		return filter(row);
	};

	const evaluateCell = (
		sheet: OsWorkbookSheet,
		rowIndex: number,
		columnIndex_: number,
	): FormulaValue => {
		const key = `${sheet.id}:${rowIndex}:${columnIndex_}`;
		const cached = memo.get(key);
		if (cached !== undefined || memo.has(key)) {
			if (cached instanceof Error && cached.message === "#CYCLE!") circular++;
			return cached ?? null;
		}
		if (evaluating.has(key)) {
			circular++;
			return new Error("#CYCLE!");
		}
		evaluating.add(key);
		const cell = cellAt(sheet, rowIndex, columnIndex_);
		const input = cell?.input ?? "";
		if (!input.startsWith("=") || cell?.format?.numberFormat === "text") {
			const isText =
				cell?.format?.numberFormat === "text" ||
				choicesAt(sheet, rowIndex, columnIndex_)?.includes(input);
			const duration = isText
				? undefined
				: workbookDurationInputSerial(input, cell?.format);
			const value = withCellNumberFormat(
				isText
					? input
					: duration !== undefined
						? new FormattedFormulaNumber(duration, "duration")
						: (workbookDateInputSerial(input, cell?.format) ??
							formulaLiteralValue(input)),
				cell?.format,
			);
			memo.set(key, value);
			evaluating.delete(key);
			return value;
		}

		const parser = new Parser();
		registerWorkbookFunctions(parser);
		if (isWorkbookLinkFormula(input)) {
			parser.on("callFunction", (name, args) => {
				if (name.toUpperCase() !== "HYPERLINK") return;
				const target = validWorkbookLink(args[0]);
				if (target) destinations.set(key, target);
				else destinations.delete(key);
			});
		}
		parser.on("callCellValue", (coordinate, done) => {
			done(
				coordinateValue(coordinate, (row, column) =>
					evaluateCell(sheet, row, column),
				),
			);
		});
		parser.on("callRangeValue", (start, end, done) => {
			done(
				rangeValue(
					sheet,
					start.row.index,
					start.column.index,
					end.row.index,
					end.column.index,
					evaluateCell,
				),
			);
		});

		const references = new Map<string, Reference>();
		parser.on("callVariable", (name, done) => {
			const reference = references.get(name);
			if (!reference) return;
			const { sheet: target, range, single } = reference;
			if (!target || !range) {
				done(new Error("#REF!"));
				return;
			}
			const { rowStart, columnStart, rowEnd, columnEnd } = range;
			done(
				single
					? evaluateCell(target, rowStart, columnStart)
					: rangeValue(
							target,
							rowStart,
							columnStart,
							rowEnd,
							columnEnd,
							evaluateCell,
						),
			);
		});
		const expression = input
			.slice(1)
			.replace(
				FORMULA_REFERENCE,
				(match, prefix: string | undefined, address: string | undefined) => {
					if (
						!address ||
						(!prefix && FORMULA_BOUNDED_REFERENCE.test(address))
					) {
						return match;
					}
					const variable = `TEDIX_REFERENCE_${references.size}`;
					const name = prefix?.slice(0, -1);
					references.set(variable, {
						sheet: name
							? sheetByName(
									workbook,
									name.startsWith("'")
										? name.slice(1, -1).replaceAll("''", "'")
										: name,
								)
							: sheet,
						range: formulaRange(address),
						single: !address.includes(":"),
					});
					return variable;
				},
			);
		const before = circular;
		const result = parseWorkbookExpression(
			parser,
			expression,
			(args, ignoreManual) => {
				if (!args.length) return new Error("#VALUE!");
				let sum = 0;
				for (const arg of args) {
					const address = arg.trim();
					const crossSheet = references.get(address);
					const target = crossSheet ? crossSheet.sheet : sheet;
					const range = crossSheet ? crossSheet.range : formulaRange(address);
					if (!target || !range)
						return new Error(
							!target || address === "#REF!" ? "#REF!" : "#VALUE!",
						);
					const lastRow = Math.min(range.rowEnd, target.rows.length - 1);
					for (let row = range.rowStart; row <= lastRow; row++) {
						if (
							(ignoreManual && manualRows.get(target.id)?.has(row)) ||
							isFiltered(target, row)
						)
							continue;
						const lastColumn = Math.min(
							range.columnEnd,
							target.columns.length - 1,
						);
						for (
							let column = range.columnStart;
							column <= lastColumn;
							column++
						) {
							const source = cellAt(target, row, column);
							if (!source) continue;
							if (
								target === sheet &&
								row === rowIndex &&
								column === columnIndex_
							)
								return new Error("#CYCLE!");
							if (hasSubtotal(source)) continue;
							const value = formulaOperand(
								displayedValue(target, source, row, column),
							);
							if (value instanceof Error) return value;
							if (typeof value === "number") sum += value;
						}
					}
				}
				return sum;
			},
		);
		const parsed =
			result instanceof Error &&
			result.message === "#ERROR!" &&
			circular > before
				? new Error("#CYCLE!")
				: result;
		const value = withCellNumberFormat(
			parsed instanceof Error || parsed instanceof FormattedFormulaNumber
				? parsed
				: scalarResult(formulaOperand(parsed)),
			cell?.format,
		);
		memo.set(key, value);
		evaluating.delete(key);
		return value;
	};

	const hasStaleDuration =
		refreshSavedCaches &&
		workbook.sheets.some((sheet) =>
			sheet.rows.some((row, rowIndex) =>
				row.some(
					(cell, columnIndex_) =>
						cell &&
						typeof cell.value !== "number" &&
						workbookDurationInputSerial(cell.input, cell.format) !==
							undefined &&
						!choicesAt(sheet, rowIndex, columnIndex_)?.includes(cell.input),
				),
			),
		);

	// A date can reach a formula through references as well as functions.
	// Skip this pass on workbooks with no date source or cached date result.
	const hasDateSource =
		refreshSavedCaches &&
		workbook.sheets.some((sheet) =>
			sheet.rows.some((row) =>
				row.some(
					(cell) =>
						cell &&
						(cell.format?.numberFormat === "date" ||
							cell.format?.numberFormat === "datetime" ||
							cell.valueFormat === "date" ||
							cell.valueFormat === "datetime" ||
							(isFormulaCell(cell) &&
								calledFunctions(cell.input).some(dateFunctionFormat))),
				),
			),
		);

	return {
		...workbook,
		sheets: workbook.sheets.map((sheet) => ({
			...sheet,
			rows: sheet.rows.map((row, rowIndex) =>
				row.map((current, columnIndex_) => {
					if (!current) return null;
					const linkFormula =
						isFormulaCell(current) && isWorkbookLinkFormula(current.input);
					const withValue = (value: FormulaValue) => {
						const {
							formulaLink: _cached,
							valueFormat: _cachedFormat,
							...cell
						} = current;
						const target =
							linkFormula && !(value instanceof Error)
								? destinations.get(`${sheet.id}:${rowIndex}:${columnIndex_}`)
								: undefined;
						const valueFormat = computedFormat(cell, value);
						return {
							...cell,
							value: scalarResult(value),
							...(valueFormat ? { valueFormat } : {}),
							...(target ? { formulaLink: target } : {}),
						};
					};
					if (refreshSavedCaches) {
						if (hasStaleDuration && !isFormulaCell(current)) {
							const duration = workbookDurationInputSerial(
								current.input,
								current.format,
							);
							if (
								duration !== undefined &&
								!choicesAt(sheet, rowIndex, columnIndex_)?.includes(
									current.input,
								)
							)
								return withValue(duration);
						}
						if (!isFormulaCell(current)) return current;
						const refresh =
							linkFormula ||
							hasStaleDuration ||
							TEXT_FORMULA.test(current.input.slice(1));
						if (!refresh && !hasDateSource) return current;
						const result = evaluateCell(sheet, rowIndex, columnIndex_);
						if (result instanceof Error && !linkFormula) return current;
						// Preserve unrelated imported formula caches, including formulas
						// the local parser can evaluate differently from Excel.
						if (
							refresh ||
							computedFormat(current, result) ||
							current.valueFormat ||
							current.value === current.input ||
							current.value === null
						)
							return withValue(result);
						return current;
					}
					const value = displayedValue(sheet, current, rowIndex, columnIndex_);
					return withValue(value);
				}),
			),
		})),
	};
}

/**
 * Refresh caches saved before subtotal, duration, text and date calculations
 * used their current rules.
 */
export function refreshWorkbookDisplayCaches(workbook: OsWorkbook): OsWorkbook {
	// A saved subtotal (or a formula using it) may predate filter-aware sums.
	if (
		workbook.sheets.some((sheet) =>
			sheet.rows.some((row) => row.some((cell) => cell && hasSubtotal(cell))),
		)
	)
		return evaluateWorkbook(workbook);
	return evaluateWorkbookPass(workbook, true);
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
