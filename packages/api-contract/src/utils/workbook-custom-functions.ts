import type { Parser } from "hot-formula-parser";
import {
	datedif,
	text,
	WORKBOOK_DATE_FUNCTIONS,
} from "./workbook-date-text-functions";
import {
	dateFunctionFormat,
	FormattedFormulaNumber,
	formattedFormulaNumber,
	formulaOperand,
} from "./workbook-date-formulas";
import { dateOperand } from "./workbook-calendar-functions";
import { typedAmount } from "./typed-amount";
import { criteriaMatches, matchIndex } from "./workbook-function-matching";

type Fn = (args: unknown[]) => unknown;
const error = (name: string) => new Error(name);
const flat = (value: unknown): unknown[] =>
	Array.isArray(value) ? value.flat(Infinity) : [value];
const nums = (args: unknown[]) =>
	flat(args).filter((v): v is number => typeof v === "number");
const matrix = (value: unknown): unknown[][] =>
	Array.isArray(value)
		? Array.isArray(value[0])
			? value
			: [value]
		: [[value]];
function lookup(args: unknown[], horizontal: boolean): unknown {
	const [target, raw, index, approximate = true] = args;
	const rows = matrix(raw);
	const table = horizontal
		? (rows[0] ?? []).map((_, i) => rows.map((row) => row[i]))
		: rows;
	const column = Math.trunc(Number(index));
	if (!Number.isFinite(column) || column < 1) return error("#VALUE!");
	if (column > (table[0]?.length ?? 0)) return error("#REF!");
	const row = matchIndex(
		target,
		table.map((row) => row[0]),
		approximate ? 1 : 0,
	);
	return row < 0 ? error("#N/A") : (table[row]?.[column - 1] ?? 0);
}
function variance(args: unknown[], sample: boolean): number | Error {
	const values = nums(args);
	const count = values.length - (sample ? 1 : 0);
	if (count <= 0) return error("#DIV/0!");
	const mean = values.reduce((a, b) => a + b, 0) / values.length;
	return values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / count;
}
function stdev(args: unknown[], sample: boolean): number | Error {
	const value = variance(args, sample);
	return typeof value === "number" ? Math.sqrt(value) : value;
}

type SumCondition = { cells: unknown[][]; criterion: unknown };

function sumMatchingCells(
	scope: unknown[][],
	amounts: unknown[][],
	conditions: SumCondition[],
): number {
	let total = 0;
	for (const [rowIndex, row] of scope.entries()) {
		for (let column = 0; column < row.length; column += 1) {
			const amount = amounts[rowIndex]?.[column];
			if (
				typeof amount === "number" &&
				conditions.every(({ cells, criterion }) =>
					criteriaMatches(cells[rowIndex]?.[column], criterion),
				)
			) {
				total += amount;
			}
		}
	}
	return total;
}

function sumif(args: unknown[]): number | Error {
	if (args.length < 2 || args.length > 3) return error("#VALUE!");
	const [range, criterion, sumRange = range] = args;
	const cells = matrix(range);
	return sumMatchingCells(cells, matrix(sumRange), [{ cells, criterion }]);
}

function sumifs([sumRange, ...pairs]: unknown[]): number | Error {
	if (pairs.length < 2 || pairs.length % 2 !== 0) return error("#VALUE!");
	const amounts = matrix(sumRange);
	const conditions: SumCondition[] = [];
	for (let index = 0; index < pairs.length; index += 2) {
		const cells = matrix(pairs[index]);
		if (
			cells.length !== amounts.length ||
			cells.some((row, rowIndex) => row.length !== amounts[rowIndex]!.length)
		) {
			return error("#VALUE!");
		}
		conditions.push({ cells, criterion: pairs[index + 1] });
	}
	return sumMatchingCells(amounts, amounts, conditions);
}

/** Text adds nothing unless all of it is one number or amount. */
export function workbookSumNumber(value: unknown): number | undefined {
	if (typeof value === "number") return value;
	if (typeof value !== "string" || !value.trim()) return undefined;
	const plain = Number(value);
	return Number.isFinite(plain) ? plain : typedAmount(value)?.value;
}

export const WORKBOOK_CUSTOM_FUNCTIONS: Record<string, Fn> = {
	HYPERLINK: ([address, label = address]) => label,
	VLOOKUP: (args) => lookup(args, false),
	HLOOKUP: (args) => lookup(args, true),
	INDEX: ([raw, row, column]) => {
		const table = matrix(raw);
		let r = Math.trunc(Number(row)),
			c = column === undefined ? 1 : Math.trunc(Number(column));
		if (!Number.isFinite(r) || !Number.isFinite(c)) return error("#VALUE!");
		if (table.length === 1 && column === undefined) {
			c = r;
			r = 1;
		}
		if (r < 1 || c < 1 || r > table.length || c > (table[0]?.length ?? 0))
			return error("#REF!");
		return table[r - 1]?.[c - 1] ?? 0;
	},
	MATCH: ([target, raw, mode = 1]) => {
		const i = matchIndex(target, flat(raw), Number(mode));
		return i < 0 ? error("#N/A") : i + 1;
	},
	LOOKUP: ([target, raw, results]) => {
		const table = matrix(raw);
		const horizontal = (table[0]?.length ?? 0) > table.length;
		const values =
			results === undefined
				? horizontal
					? table[0]!
					: table.map((row) => row[0])
				: flat(raw);
		const resultValues =
			results === undefined
				? horizontal
					? table[table.length - 1]!
					: table.map((row) => row[row.length - 1])
				: flat(results);
		const i = matchIndex(target, values, 1);
		return i < 0 ? error("#N/A") : (resultValues[i] ?? error("#N/A"));
	},
	CONCAT: (args) =>
		flat(args)
			.map((v) => (v == null ? "" : String(v)))
			.join(""),
	TEXTJOIN: ([delimiter, skip, ...args]) =>
		flat(args)
			.filter((v) => !skip || (v != null && v !== ""))
			.map((v) => (v == null ? "" : String(v)))
			.join(String(delimiter)),
	TEXT: text,
	DATEDIF: datedif,
	RANK: ([raw, values, order]) => {
		const n = Number(raw),
			list = nums([values]);
		return list.includes(n)
			? 1 + list.filter((v) => (order ? v < n : v > n)).length
			: error("#N/A");
	},
	STDEV: (args) => stdev(args, true),
	"STDEV.S": (args) => stdev(args, true),
	"STDEV.P": (args) => stdev(args, false),
	VAR: (args) => variance(args, true),
	"VAR.S": (args) => variance(args, true),
	"VAR.P": (args) => variance(args, false),
	PERCENTILE: ([raw, percentile]) => {
		const values = nums([raw]).sort((a, b) => a - b),
			p = Number(percentile);
		if (!values.length || !Number.isFinite(p) || p < 0 || p > 1)
			return error("#NUM!");
		const index = (values.length - 1) * p,
			lo = Math.floor(index);
		return (
			values[lo]! + (values[Math.ceil(index)]! - values[lo]!) * (index - lo)
		);
	},
	MODE: (args) => {
		const frequencies = new Map<number, { value: number; count: number }>();
		for (const value of nums(args)) {
			if (Number.isNaN(value)) continue;
			const entry = frequencies.get(value);
			if (entry) entry.count += 1;
			else frequencies.set(value, { value, count: 1 });
		}

		let best: number | Error = error("#N/A"),
			count = 1;
		// Equal final counts favor the value that appeared first.
		for (const { value, count: occurrences } of frequencies.values()) {
			if (occurrences > count) {
				best = value;
				count = occurrences;
			}
		}
		return best;
	},
	COUNTIF: ([raw, criterion]) =>
		flat(raw).filter((value) => criteriaMatches(value, criterion)).length,
	SUM: (args) =>
		flat(args).reduce<number>(
			(total, value) => total + (workbookSumNumber(value) ?? 0),
			0,
		),
	SUMIF: sumif,
	SUMIFS: sumifs,
	VALUE: ([value]) => {
		const n = Number(String(value).replaceAll(",", "").replace(/%$/, ""));
		return Number.isFinite(n)
			? n / (String(value).endsWith("%") ? 100 : 1)
			: error("#VALUE!");
	},
	// The library drops the sign: a shift from 22:00 to 06:00 would be 16 hours.
	MOD: ([rawNumber, rawDivisor]) => {
		const number = Number(dateOperand(rawNumber ?? 0)),
			divisor = Number(dateOperand(rawDivisor ?? 0));
		if (!Number.isFinite(number) || !Number.isFinite(divisor))
			return error("#VALUE!");
		if (divisor === 0) return error("#DIV/0!");
		return number - divisor * Math.floor(number / divisor);
	},
	N: ([v]) =>
		typeof v === "number" ? v : typeof v === "boolean" ? Number(v) : 0,
	NA: () => error("#N/A"),
	...WORKBOOK_DATE_FUNCTIONS,
};

export const WORKBOOK_CUSTOM_FUNCTION_NAMES = Object.keys(
	WORKBOOK_CUSTOM_FUNCTIONS,
);

const CALCULATES = new Set(["+", "-", "*", "/", "^"]);
const COMPARES = new Set(["=", "<>", "<", "<=", ">", ">="]);

export function registerWorkbookFunctions(parser: Parser): void {
	const { yy } = parser.parser;
	const operate = yy.evaluateByOperator;
	yy.evaluateByOperator = (operator, operands = []) => {
		const plain = operands.map(formulaOperand);
		const calculates = CALCULATES.has(operator);
		// Two texts compare as texts; a date text beside a number as a date.
		const dates =
			calculates ||
			(COMPARES.has(operator) &&
				plain.some((value) => typeof value === "number"));
		const values = plain.map((value) =>
			// An empty cell counts as 0 and TRUE as 1.
			calculates && (value === null || typeof value === "boolean")
				? Number(value)
				: dates
					? dateOperand(value)
					: value,
		);
		const failure = values.find((value) => value instanceof Error);
		if (failure) throw failure;
		const result = operate(operator, values);
		if (operator !== "+" && operator !== "-") return result;
		const [left, right] = operands.map((operand) =>
			operand instanceof FormattedFormulaNumber && operand.format !== "duration"
				? operand.format
				: undefined,
		);
		// Adding a day offset to a date (or subtracting it) yields a date.
		// Subtracting two dates yields a plain count of days.
		const format =
			operator === "+" && (!left || !right)
				? (left ?? right)
				: operator === "-" && !right
					? left
					: undefined;
		return formattedFormulaNumber(result, format);
	};

	const toNumber = yy.toNumber;
	yy.toNumber = (value) =>
		value instanceof FormattedFormulaNumber ? value : toNumber(value);

	const invertNumber = yy.invertNumber;
	yy.invertNumber = (value) => invertNumber(formulaOperand(value));

	const call = yy.callFunction;
	yy.callFunction = (name, args = []) => {
		const result = call(name, args.map(formulaOperand));
		const upper = name.toUpperCase();
		const dateFormat = dateFunctionFormat(upper);
		if (dateFormat) return formattedFormulaNumber(result, dateFormat);
		if (upper === "SUM") {
			const summands = flat(args).filter(
				(value) => workbookSumNumber(formulaOperand(value)) !== undefined,
			);
			if (
				summands.length &&
				summands.every(
					(value) =>
						value instanceof FormattedFormulaNumber &&
						value.format === "duration",
				)
			)
				return formattedFormulaNumber(result, "duration");
		}
		return result;
	};
	parser.on("callFunction", (_name, args) => {
		const failure = flat(args).find((value) => value instanceof Error);
		if (failure) throw failure;
	});
	for (const [name, fn] of Object.entries(WORKBOOK_CUSTOM_FUNCTIONS))
		parser.setFunction(name, fn);
}
