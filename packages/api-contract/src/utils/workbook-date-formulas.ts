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

/** The function call an expression starts with, its arguments and what follows. */
function leadingCall(expression: string) {
	const name = /^\s*([A-Z][A-Z.]*)\s*\(/i.exec(expression);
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
					name: name[1]!.toUpperCase(),
					args,
					rest: expression.slice(at + 1),
				};
			start = at + 1;
		} else if (closes) depth--;
	}
	return undefined;
}

function expressionFormat(expression: string): "date" | "datetime" | undefined {
	const call = leadingCall(expression);
	// A date plus or minus whole days is a date; one date minus another is not.
	if (!call || !/^(?:\s*[+-]\s*\d+)*\s*$/.test(call.rest)) return undefined;
	if (DATE_FUNCTIONS.has(call.name)) return "date";
	if (call.name === "NOW") return "datetime";
	const results =
		call.name === "IF"
			? call.args.slice(1)
			: call.name === "IFERROR" || call.name === "IFNA"
				? call.args
				: [];
	for (const result of results) {
		const format = expressionFormat(result);
		if (format) return format;
	}
	return undefined;
}

/**
 * The date format a formula's result needs. Spreadsheets store dates as day
 * counts, so without it =DATE(2026,11,15) shows as 46341.
 */
export function dateFormulaFormat(input: string) {
	return input.startsWith("=") ? expressionFormat(input.slice(1)) : undefined;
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
