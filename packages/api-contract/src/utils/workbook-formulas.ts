/// <reference path="../types/hot-formula-parser.d.ts" />

import type {
	OsSheetCell,
	OsWorkbook,
	OsWorkbookCell,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { Parser, type FormulaCoordinate } from "hot-formula-parser";

import {
	type FormulaValueFormat,
	hasConditionalDateFormat,
} from "./workbook-date-formulas";
import {
	spreadsheetSerial,
	workbookDateInputSerial,
	workbookDurationInputSerial,
} from "./workbook-number-format";
import { refreshOsWorkbookPivots } from "./os-workbook-pivot";
import {
	registerWorkbookFunctions,
	workbookSumNumber,
} from "./workbook-custom-functions";
import { isWorkbookLinkFormula, validWorkbookLink } from "./workbook-links";
import { TEXT_FORMULA } from "./workbook-date-text-functions";
import { parseWorkbookExpression } from "./workbook-expression";
import { calledFunctions } from "./excel-function-names";
import { rowIsFiltered } from "./workbook-filter";
import { choicesAt } from "@tedix/api-contract/utils/sheet-choice-lists";
import {
	isFormulaCell,
	literalCellValue,
} from "@tedix/api-contract/utils/workbook-literals";

type FormulaValue = OsSheetCell | Error;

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

const FORMULA_TEXT_OR_CROSS_SHEET_REFERENCE =
	/("(?:[^"]|"")*(?:"|$))|(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_ ]*))!(\$?[A-Z]+\$?\d+(?::\$?[A-Z]+\$?\d+)?)/gi;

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
	const match = /^\$?([A-Z]+)\$?([1-9]\d*)(?::\$?([A-Z]+)\$?([1-9]\d*))?$/.exec(
		address.toUpperCase(),
	);
	if (!match) return null;
	const firstColumn = columnIndex(match[1]!);
	const firstRow = Number(match[2]) - 1;
	const lastColumn = match[3] ? columnIndex(match[3]) : firstColumn;
	const lastRow = match[4] ? Number(match[4]) - 1 : firstRow;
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
 * small preprocessor maps cross-sheet references to parser variables.
 */
function evaluateWorkbookPass(
	workbook: OsWorkbook,
	refreshSavedCaches = false,
): OsWorkbook {
	const memo = new Map<string, FormulaValue>();
	const destinations = new Map<string, string>();
	const inferredFormats = new Map<string, FormulaValueFormat>();
	const evaluating = new Set<string>();
	const filters = new Map<string, (row: number) => boolean>();
	const manualRows = new Map(
		workbook.sheets.map((sheet) => [sheet.id, new Set(sheet.hiddenRows)]),
	);
	// The parser knows no circular error and turns it into a general one.
	let circular = 0;

	const formatAt = (
		sheet: OsWorkbookSheet,
		rowIndex: number,
		columnIndex_: number,
	): FormulaValueFormat | undefined => {
		const format =
			cellAt(sheet, rowIndex, columnIndex_)?.format?.numberFormat ??
			"automatic";
		if (format === "automatic")
			return inferredFormats.get(`${sheet.id}:${rowIndex}:${columnIndex_}`);
		return format === "date" || format === "datetime" || format === "duration"
			? format
			: undefined;
	};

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
	const computedFormat = (
		sheet: OsWorkbookSheet,
		cell: OsWorkbookCell,
		row: number,
		column: number,
		value: FormulaValue,
	) =>
		typeof value === "number" &&
		isFormulaCell(cell) &&
		(cell.format?.numberFormat ?? "automatic") === "automatic"
			? formatAt(sheet, row, column)
			: undefined;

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
					valueFormat: computedFormat(sheet, cell, r, c, value),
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
			if (duration !== undefined) inferredFormats.set(key, "duration");
			const value = isText
				? input
				: (duration ??
					workbookDateInputSerial(input, cell?.format) ??
					formulaLiteralValue(input));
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
				FORMULA_TEXT_OR_CROSS_SHEET_REFERENCE,
				(
					match,
					text: string | undefined,
					quotedName: string | undefined,
					plainName: string | undefined,
					address: string,
				) => {
					if (text !== undefined) return match;
					const variable = `TEDIX_REFERENCE_${references.size}`;
					references.set(variable, {
						sheet: sheetByName(
							workbook,
							quotedName?.replaceAll("''", "'") ?? plainName ?? "",
						),
						range: formulaRange(address),
						single: !address.includes(":"),
					});
					return variable;
				},
			);
		const reference = (name: string) =>
			references.get(name) ?? { sheet, range: formulaRange(name) };
		const before = circular;
		const { value: result, valueFormat } = parseWorkbookExpression(
			parser,
			expression,
			(name) => {
				const source = reference(name);
				if (source.sheet && source.range)
					return formatAt(
						source.sheet,
						source.range.rowStart,
						source.range.columnStart,
					);
			},
			(args, branchFormats) => {
				let hasDuration = false;
				for (const arg of args) {
					const name = arg.trim().toUpperCase();
					if (branchFormats.get(name) === "duration") {
						hasDuration = true;
						continue;
					}
					const source = reference(name);
					// Other expressions may produce a plain number. Keep their sum numeric.
					if (!source.sheet || !source.range) return false;
					const { sheet: target, range } = source;
					for (
						let row = range.rowStart;
						row <= range.rowEnd && row < target.rows.length;
						row++
					) {
						for (
							let column = range.columnStart;
							column <= range.columnEnd && column < target.columns.length;
							column++
						) {
							const value = memo.get(`${target.id}:${row}:${column}`);
							if (workbookSumNumber(value) === undefined) continue;
							if (formatAt(target, row, column) !== "duration") return false;
							hasDuration = true;
						}
					}
				}
				return hasDuration;
			},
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
							const value = displayedValue(target, source, row, column);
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
		const value = parsed instanceof Error ? parsed : scalarResult(parsed);
		// A part of a day added to a date gives it a time.
		if (valueFormat)
			inferredFormats.set(
				key,
				valueFormat === "date" &&
					typeof value === "number" &&
					!Number.isInteger(value)
					? "datetime"
					: valueFormat,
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
						const valueFormat = computedFormat(
							sheet,
							cell,
							rowIndex,
							columnIndex_,
							value,
						);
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
						if (
							current.format?.numberFormat === "text" ||
							!current.input.startsWith("=") ||
							!(
								linkFormula ||
								hasStaleDuration ||
								TEXT_FORMULA.test(current.input.slice(1)) ||
								hasConditionalDateFormat(current.input)
							)
						)
							return current;
						const result = evaluateCell(sheet, rowIndex, columnIndex_);
						return result instanceof Error && !linkFormula
							? current
							: withValue(result);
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
