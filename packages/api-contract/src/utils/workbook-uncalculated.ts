import { SUPPORTED_FORMULAS } from "hot-formula-parser";
import { calledFunctions } from "./excel-function-names";
import type { OfficeFileContent } from "./office-file-read";
import { WORKBOOK_CUSTOM_FUNCTION_NAMES } from "./workbook-custom-functions";
import { WORKBOOK_LAZY_FUNCTIONS } from "./workbook-expression";

const CALCULATED: ReadonlySet<string> = new Set([
	...SUPPORTED_FORMULAS,
	...WORKBOOK_CUSTOM_FUNCTION_NAMES,
	...WORKBOOK_LAZY_FUNCTIONS,
]);
/** These fill several cells, which a Tedix formula cannot. */
const FILLS_CELLS = /^\s*(?:UNIQUE|TRANSPOSE|FREQUENCY|MMULT|MUNIT)\(/i;
/** How Google Sheets writes a formula that only it can calculate. */
const GOOGLE_ONLY = /__xludf\.DUMMYFUNCTION\(\s*"((?:[^"]|"")*)"/i;

/** References the calculator does not read, by what people call them. */
const UNREAD_REFERENCES: readonly [string, RegExp][] = [
	["links to other files", /\[\d+\]/],
	["Excel tables", /[\p{L}\p{N}_]\[/u],
	[
		"whole columns or rows such as A:A",
		/(?<![\w.$:])\$?[A-Z]{1,3}(?:\$?\d+)?:\$?[A-Z]{1,3}(?![\w$(.])|(?<![\w.$:])\$?\d+:\$?\d+(?![\w.])/i,
	],
];

/** What in a formula Tedix cannot calculate, or null if it can do all of it. */
function uncalculated(formula: string): string[] | null {
	const google = GOOGLE_ONLY.exec(formula)?.[1];
	const source = google?.replaceAll('""', '"') ?? formula;
	const called = calledFunctions(source);
	const unquoted = source.replace(/"(?:[^"]|"")*"/g, '""');
	const parts = [
		...called.filter((name) => !CALCULATED.has(name)),
		...UNREAD_REFERENCES.filter(([, pattern]) => pattern.test(unquoted)).map(
			([label]) => label,
		),
	];
	if (parts.length) return parts;
	if (google !== undefined || FILLS_CELLS.test(source))
		return called.slice(0, 1);
	return null;
}

/**
 * Keep the last saved value where Tedix cannot calculate the formula, instead
 * of an error that spreads to every total. Counts them for the copy notice.
 */
export function keepUncalculatedValues(
	content: OfficeFileContent,
): OfficeFileContent {
	if (content.kind !== "sheet") return content;
	const parts = new Set<string>();
	let count = 0;
	const sheets = content.sheets.map((sheet) => ({
		...sheet,
		formulas: sheet.formulas.filter(({ row, column, formula }) => {
			const found = uncalculated(formula);
			// Without a saved value the formula itself says more than an empty cell.
			if (!found || sheet.rows[row]?.[column] == null) return true;
			count += 1;
			for (const part of found) parts.add(part);
			return false;
		}),
	}));
	if (!count) return content;
	return {
		...content,
		sheets,
		copyLosses: { ...content.copyLosses, uncalculated: count },
		uncalculatedParts: [...parts],
	};
}
