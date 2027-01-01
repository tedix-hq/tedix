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

/** A date plus or minus whole days is a date; one date minus another is not. */
const WHOLE_DAYS = /^(?:\s*[+-]\s*\d+)*\s*$/;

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
	let quoted = false;
	for (let at = start; at < expression.length; at++) {
		const character = expression[at]!;
		if (character === '"') quoted = !quoted;
		if (quoted) continue;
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
	const call = leadingCall(expression);
	if (!call || !WHOLE_DAYS.test(call.rest)) return ["number"];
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
 * conditions, as in =IF(A1>0,DATE(2026,11,15),250). Its format is known only
 * once it is calculated, and can change with the cells it reads.
 */
export function hasConditionalDateFormat(input: string): boolean {
	return formulaFormats(input).size > 1;
}

/**
 * The date format of an expression whose conditions are already resolved.
 * `formatOf` gives the format behind a name such as B2.
 */
export function resolvedDateFormat(
	expression: string,
	formatOf: (name: string) => DateFormat | undefined,
): DateFormat | undefined {
	const named = /^\s*([A-Z_$][\w$]*)(.*)$/is.exec(expression);
	if (named && WHOLE_DAYS.test(named[2]!))
		return formatOf(named[1]!.toUpperCase());
	const call = leadingCall(expression);
	if (!call || !WHOLE_DAYS.test(call.rest)) return undefined;
	return call.name === "" && call.args.length === 1
		? resolvedDateFormat(call.args[0]!, formatOf)
		: functionFormat(call.name);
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
