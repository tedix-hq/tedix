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
import {
	type OsWorkbookCellRange,
	parseWorkbookRange,
	refreshOsWorkbookPivots,
} from "./os-workbook-pivot";
import {
	registerWorkbookFunctions,
	workbookSumNumber,
} from "./workbook-custom-functions";
import { isWorkbookLinkFormula, validWorkbookLink } from "./workbook-links";
import { TEXT_FORMULA } from "./workbook-date-text-functions";
import { parseWorkbookExpression } from "./workbook-expression";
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
	/("(?:[^"]|"")*(?:"|$))|(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_ ]*))!\$?([A-Z]+)\$?(\d+)(?::\$?([A-Z]+)\$?(\d+))?/g;

function columnIndex(label: string): number {
	let result = 0;
	for (const character of label) {
		result = result * 26 + (character.charCodeAt(0) - 64);
	}
	return result - 1;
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

		const crossSheetReferences = new Map<
			string,
			{ sheet: OsWorkbookSheet; range: OsWorkbookCellRange }
		>();
		let variableIndex = 0;
		const expression = input
			.slice(1)
			.replace(
				FORMULA_TEXT_OR_CROSS_SHEET_REFERENCE,
				(
					match,
					text: string | undefined,
					quotedName: string | undefined,
					plainName: string | undefined,
					startColumn: string,
					startRow: string,
					endColumn: string | undefined,
					endRow: string | undefined,
				) => {
					if (text !== undefined) return match;
					const target = sheetByName(
						workbook,
						quotedName?.replaceAll("''", "'") ?? plainName ?? "",
					);
					const firstRow = Number(startRow) - 1;
					const firstColumn = columnIndex(startColumn);
					const isRange = endColumn !== undefined && endRow !== undefined;
					const lastRow = isRange ? Number(endRow) - 1 : firstRow;
					const lastColumn = isRange ? columnIndex(endColumn) : firstColumn;
					const variable = `TEDIX_REFERENCE_${variableIndex++}`;
					if (target)
						crossSheetReferences.set(variable, {
							sheet: target,
							range: {
								rowStart: firstRow,
								columnStart: firstColumn,
								rowEnd: lastRow,
								columnEnd: lastColumn,
							},
						});
					if (!isRange) {
						parser.setVariable(
							variable,
							target
								? evaluateCell(target, firstRow, firstColumn)
								: new Error("#REF!"),
						);
						return variable;
					}
					parser.setVariable(
						variable,
						target
							? rangeValue(
									target,
									firstRow,
									firstColumn,
									lastRow,
									lastColumn,
									evaluateCell,
								)
							: [],
					);
					return variable;
				},
			);
		const reference = (name: string) => {
			const crossSheet = crossSheetReferences.get(name);
			if (crossSheet) return crossSheet;
			const range = parseWorkbookRange(name);
			return range ? { sheet, range } : undefined;
		};
		const before = circular;
		const { value: result, valueFormat } = parseWorkbookExpression(
			parser,
			expression,
			(name) => {
				const source = reference(name);
				if (source)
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
					if (!source) return false;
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
						const inferred = formatAt(sheet, rowIndex, columnIndex_);
						const valueFormat =
							typeof value === "number" &&
							isFormulaCell(cell) &&
							(cell.format?.numberFormat ?? "automatic") === "automatic"
								? inferred
								: undefined;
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
					const value = isFormulaCell(current)
						? evaluateCell(sheet, rowIndex, columnIndex_)
						: choicesAt(sheet, rowIndex, columnIndex_)?.includes(current.input)
							? current.input
							: literalCellValue(current);
					return withValue(value);
				}),
			),
		})),
	};
}

/**
 * Refresh caches saved before typed durations, TEXT, and conditional date formats
 * were calculated as they are today.
 */
export function refreshWorkbookDisplayCaches(workbook: OsWorkbook): OsWorkbook {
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
