import type { Parser } from "hot-formula-parser";
import {
	type FormulaValueFormat,
	resolvedFormulaFormat,
} from "./workbook-date-formulas";
import { same } from "./workbook-function-matching";

// The underlying grammar eagerly throws on errors. Resolve only these calls
// before parsing their parent so unused branches and error predicates work.
export const WORKBOOK_LAZY_FUNCTIONS = [
	"IFERROR",
	"IFNA",
	"ISERROR",
	"ISERR",
	"ISNA",
	"ERRORTYPE",
	"IFS",
	"SWITCH",
	"IF",
] as const;
const errorNames = [
	"#NULL!",
	"#DIV/0!",
	"#VALUE!",
	"#REF!",
	"#NAME?",
	"#NUM!",
	"#N/A",
	"#CYCLE!",
];
/**
 * The value of an expression, and the format of the branch it came from.
 */
export function parseWorkbookExpression(
	parser: Parser,
	expression: string,
	referenceFormat: (name: string) => FormulaValueFormat | undefined,
	isDurationSum: (
		args: string[],
		branchFormats: ReadonlyMap<string, FormulaValueFormat | undefined>,
	) => boolean,
	sumVisible: (references: string[], ignoreManual: boolean) => unknown,
): { value: unknown; valueFormat: FormulaValueFormat | undefined } {
	let variable = 0;
	// The format of the expression evaluated last.
	let valueFormat: FormulaValueFormat | undefined;
	const branchFormats = new Map<string, FormulaValueFormat | undefined>();
	const evaluate = (source: string): unknown => {
		let rewritten = "";
		for (let i = 0; i < source.length;) {
			if (source[i] === '"') {
				const start = i++;
				let escapedQuote = false;
				let closed = false;
				while (i < source.length) {
					if (source[i++] === '"') {
						if (source[i] !== '"') {
							closed = true;
							break;
						}
						escapedQuote = true;
						i++;
					}
				}
				if (escapedQuote && closed) {
					const key = `TEDIX_STRING_${variable++}`;
					parser.setVariable(
						key,
						source.slice(start + 1, i - 1).replaceAll('""', '"'),
					);
					rewritten += key;
				} else {
					rewritten += source.slice(start, i);
				}
				continue;
			}
			const call = /^([A-Za-z_][A-Za-z0-9_.]*)\s*\(/.exec(source.slice(i));
			if (!call) {
				rewritten += source[i++];
				continue;
			}
			const name = call[1]!.toUpperCase();
			if (
				!(name === "SUBTOTAL") &&
				!WORKBOOK_LAZY_FUNCTIONS.some((name) => name === call[1]!.toUpperCase())
			) {
				rewritten += call[0];
				i += call[0].length;
				continue;
			}
			const args: string[] = [];
			let depth = 1,
				quoted = false,
				start = i + call[0].length,
				end = start;
			for (; end < source.length && depth; end++) {
				const ch = source[end];
				if (ch === '"') {
					if (quoted && source[end + 1] === '"') {
						end++;
						continue;
					}
					quoted = !quoted;
				}
				if (quoted) continue;
				if (ch === "(") depth++;
				if (ch === ")") depth--;
				if ((ch === "," && depth === 1) || depth === 0) {
					args.push(source.slice(start, end));
					start = end + 1;
				}
			}
			if (depth) return new Error("#ERROR!");
			const arg = (index: number) => evaluate(args[index] ?? "FALSE");
			const first = arg(0);
			let value: unknown;
			if (name === "SUBTOTAL") {
				if (first instanceof Error) value = first;
				else {
					const code = Number(first);
					if (code === 9 || code === 109)
						value = sumVisible(args.slice(1), code === 109);
					else {
						// Keep the parser's existing behavior for the other function codes.
						const variables = args.map((_, index) => {
							const key = `TEDIX_ARG_${variable++}`;
							parser.setVariable(key, index === 0 ? first : arg(index));
							return key;
						});
						const result = parser.parse(`SUBTOTAL(${variables.join(",")})`);
						value = result.error ? new Error(result.error) : result.result;
					}
				}
			} else if (name === "IFERROR" || name === "IFNA")
				value =
					first instanceof Error &&
					(name === "IFERROR" || first.message === "#N/A")
						? arg(1)
						: first;
			else if (name === "ISERROR") value = first instanceof Error;
			else if (name === "ISNA")
				value = first instanceof Error && first.message === "#N/A";
			else if (name === "ISERR")
				value = first instanceof Error && first.message !== "#N/A";
			else if (name === "ERRORTYPE")
				value =
					first instanceof Error
						? errorNames.indexOf(first.message) + 1
						: new Error("#N/A");
			else if (name === "IF")
				value = first instanceof Error ? first : arg(first ? 1 : 2);
			else if (name === "IFS") {
				value = new Error("#N/A");
				for (let j = 0; j < args.length; j += 2) {
					const condition = j === 0 ? first : arg(j);
					if (condition instanceof Error) {
						value = condition;
						break;
					}
					if (condition) {
						value = arg(j + 1);
						break;
					}
				}
			} else {
				value = first instanceof Error ? first : new Error("#N/A");
				if (!(first instanceof Error))
					for (let j = 1; j < args.length; j += 2) {
						if (j === args.length - 1) {
							value = arg(j);
							break;
						}
						const candidate = arg(j);
						if (candidate instanceof Error) {
							value = candidate;
							break;
						}
						if (same(first, candidate)) {
							value = arg(j + 1);
							break;
						}
					}
			}
			const key = `TEDIX_LAZY_${variable++}`;
			parser.setVariable(key, value);
			// A call that returns one of its arguments evaluates that one last.
			branchFormats.set(
				key,
				name === "ERRORTYPE" || name.startsWith("IS") || name === "SUBTOTAL"
					? undefined
					: valueFormat,
			);
			rewritten += key;
			i = end;
		}
		const result = parser.parse(rewritten);
		valueFormat = resolvedFormulaFormat(
			rewritten,
			(name) =>
				branchFormats.has(name)
					? branchFormats.get(name)
					: referenceFormat(name),
			(args) => isDurationSum(args, branchFormats),
		);
		return result.error ? new Error(result.error) : result.result;
	};
	const value = evaluate(expression);
	return { value, valueFormat };
}
