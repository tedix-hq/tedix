import type { OsOutputContent } from "../schemas/os-output-content";

const DATE_FUNCTIONS = new Set([
	"DATE",
	"DATEVALUE",
	"EDATE",
	"EOMONTH",
	"TODAY",
	"WORKDAY",
	"WORKDAY.INTL",
]);

export type DateFormat = "date" | "datetime";
export type FormulaValueFormat = DateFormat | "duration";

interface Term {
	sign: 1 | -1;
	source: string;
}

/**
 * The parts an expression adds and subtracts. Undefined when it compares or
 * joins text instead, as in =A1>0 or =A1&"x".
 */
function sumTerms(expression: string): Term[] | undefined {
	const terms: Term[] = [];
	let term: Term = { sign: 1, source: "" };
	let depth = 0;
	let quote = "";
	for (const character of expression) {
		if (quote) {
			if (character === quote) quote = "";
		} else if (character === '"' || character === "'") quote = character;
		else if (character === "(") depth++;
		else if (character === ")") depth--;
		else if (depth === 0) {
			if ("=<>&".includes(character)) return undefined;
			if (character === "+" || character === "-") {
				const before = term.source.trimEnd();
				if (!before) {
					// A sign in front of a part, as in -A1.
					if (character === "-") term.sign = term.sign === 1 ? -1 : 1;
					continue;
				}
				// The sign in 2*-3 and in 1E+5 belongs to the part itself.
				if (!/[*/^]$|(?:^|[^\w$.])[\d.]+E$/i.test(before)) {
					terms.push(term);
					term = { sign: character === "-" ? -1 : 1, source: "" };
					continue;
				}
			}
		}
		term.source += character;
	}
	return [...terms, term];
}

/**
 * The function call an expression starts with, its arguments and what follows.
 * Plain parentheses are a call without a name.
 */
function leadingCall(expression: string) {
	const name = /^\s*([A-Z][A-Z.]*)?\s*\(/i.exec(expression);
	if (!name) return undefined;
	const args: string[] = [];
	let start = name[0].length;
	let depth = 0;
	let quote = "";
	for (let at = start; at < expression.length; at++) {
		const character = expression[at]!;
		if (quote) {
			if (character === quote) quote = "";
			continue;
		}
		if (character === '"' || character === "'") quote = character;
		if (character === "(") depth++;
		const closes = character === ")";
		if (depth === 0 && (closes || character === "," || character === ";")) {
			args.push(expression.slice(start, at));
			if (closes)
				return {
					name: (name[1] ?? "").toUpperCase(),
					args,
					rest: expression.slice(at + 1),
				};
			start = at + 1;
		} else if (closes) depth--;
	}
	return undefined;
}

function functionFormat(name: string): DateFormat | undefined {
	if (DATE_FUNCTIONS.has(name)) return "date";
	return name === "NOW" ? "datetime" : undefined;
}

/** The arguments a call can return as its result, or undefined if it computes one. */
function resultArguments(name: string, args: string[]): string[] | undefined {
	switch (name) {
		case "":
			return args.length === 1 ? args : undefined;
		case "IF":
			return [args[1] ?? "", args[2] ?? "FALSE"];
		case "IFERROR":
		case "IFNA":
			return args;
		case "IFS":
			return args.filter((_, index) => index % 2 === 1);
		case "SWITCH":
			return args.filter(
				(_, index) =>
					index > 0 && (index % 2 === 0 || index === args.length - 1),
			);
	}
	return undefined;
}

/** Every format the numbers an expression can result in may need. */
function possibleFormats(expression: string): (DateFormat | "number")[] {
	// Text without a digit never becomes a number.
	if (/^\s*"[^"\d]*"\s*$/.test(expression)) return [];
	const terms = sumTerms(expression);
	if (!terms) return ["number"];
	// Whole days added to or taken from a date leave it a date.
	const open = terms.filter(({ source }) => !/^\s*\d+\s*$/.test(source));
	if (open.length !== 1 || open[0]!.sign === -1) {
		const dates = open
			.flatMap(({ source }) => possibleFormats(source))
			.filter((format) => format !== "number");
		// With A1 a number =TODAY()-A1 is a date, with A1 a date it is not.
		return [...dates, "number"];
	}
	const call = leadingCall(open[0]!.source);
	if (!call || call.rest.trim()) return ["number"];
	const format = functionFormat(call.name);
	if (format) return [format];
	return (
		resultArguments(call.name, call.args)?.flatMap(possibleFormats) ?? [
			"number",
		]
	);
}

function formulaFormats(input: string) {
	return new Set(input.startsWith("=") ? possibleFormats(input.slice(1)) : []);
}

/**
 * The date format a formula's result needs, whichever way its conditions go.
 * Spreadsheets store dates as day counts, so without it =DATE(2026,11,15)
 * shows as 46341.
 */
export function dateFormulaFormat(input: string): DateFormat | undefined {
	const [format, ...others] = formulaFormats(input);
	return format === "number" || others.length ? undefined : format;
}

/**
 * Whether a formula results in a date or in something else depending on its
 * conditions or on the cells it adds, as in =IF(A1>0,DATE(2026,11,15),250) or
 * =DATE(2026,11,15)+A1. Its format is known only once it is calculated, and can
 * change with the cells it reads.
 */
export function hasConditionalDateFormat(input: string): boolean {
	return formulaFormats(input).size > 1;
}

/**
 * The format of an expression whose conditions are already resolved.
 */
export function resolvedFormulaFormat(
	expression: string,
	formatOf: (name: string) => FormulaValueFormat | undefined,
	isDurationSum: (args: string[]) => boolean,
): FormulaValueFormat | undefined {
	const terms = sumTerms(expression);
	if (!terms) return undefined;
	// A date plus or minus numbers is a date; one date minus another is not.
	let dates = 0;
	let format: DateFormat | undefined;
	for (const { sign, source } of terms) {
		const termFormat = resolvedTermFormat(source, formatOf, isDurationSum);
		if (termFormat === "duration") {
			if (terms.length === 1 && sign === 1) return termFormat;
			continue;
		}
		if (!termFormat) continue;
		dates += sign;
		if (format !== "datetime") format = termFormat;
	}
	return dates === 1 ? format : undefined;
}

function resolvedTermFormat(
	term: string,
	formatOf: (name: string) => FormulaValueFormat | undefined,
	isDurationSum: (args: string[]) => boolean,
): FormulaValueFormat | undefined {
	const named = /^\s*([A-Z_$][\w$]*)\s*$/i.exec(term);
	if (named) return formatOf(named[1]!.toUpperCase());
	const call = leadingCall(term);
	if (!call || call.rest.trim()) return undefined;
	if (call.name === "" && call.args.length === 1)
		return resolvedFormulaFormat(call.args[0]!, formatOf, isDurationSum);
	if (call.name === "SUM" && isDurationSum(call.args)) return "duration";
	return functionFormat(call.name);
}

/**
 * Give new or changed date formulas a date format when they have no number
 * format. Cells that are the same in `previous` stay as they are.
 */
export function withDateFormulaFormats(
	content: OsOutputContent,
	previous?: OsOutputContent | null,
): OsOutputContent {
	if (content.kind !== "sheet") return content;
	const before = new Map(
		previous?.kind === "sheet"
			? previous.workbook.sheets.map((sheet) => [sheet.id, sheet.rows])
			: [],
	);
	return {
		...content,
		workbook: {
			...content.workbook,
			sheets: content.workbook.sheets.map((sheet) => ({
				...sheet,
				rows: sheet.rows.map((cells, row) =>
					cells.map((cell, column) => {
						if (
							!cell ||
							cell.format?.numberFormat ||
							before.get(sheet.id)?.[row]?.[column]?.input === cell.input
						)
							return cell;
						const numberFormat = dateFormulaFormat(cell.input);
						return numberFormat
							? { ...cell, format: { ...cell.format, numberFormat } }
							: cell;
					}),
				),
			})),
		},
	};
}
