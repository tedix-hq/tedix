import type { OsWorkbookColorRule } from "@tedix/api-contract/schemas/os-output-workbook";
import { columnName, parseWorkbookRange } from "./os-workbook-pivot";
import type { XlsxColor } from "./office-xlsx-colors";
import {
	attr,
	childElements,
	firstChild,
	firstDescendant,
	type XmlElement,
} from "./office-xml";

export type OfficeColorRule = Omit<OsWorkbookColorRule, "id">;
type Look = Pick<OfficeColorRule, "textColor" | "fillColor" | "bold">;
type Condition = Pick<
	OfficeColorRule,
	"when" | "value" | "value2" | "compareColumn"
>;

interface RepeatedRange {
	firstColumn: number;
	firstRow: number;
	lastRow: number;
}

/** Excel compares the underlying values literally and ignores blank cells. */
export function repeatedValuesFormula(
	{ firstColumn, firstRow, lastRow }: RepeatedRange,
	compareColumn?: number,
): string {
	const columns =
		compareColumn === undefined ? [firstColumn] : [firstColumn, compareColumn];
	const references = columns.map((column, index) => {
		const letter = columnName(column);
		return {
			cell: `${index ? "$" : ""}${letter}${firstRow}`,
			range: `$${letter}$${firstRow}:$${letter}$${lastRow}`,
		};
	});
	const nonblank = references.map(({ cell }) => `${cell}<>""`);
	const matches = references.map(
		({ cell, range }) => `(${range}<>"")*(${range}=${cell})`,
	);
	return `AND(${nonblank.join(",")},SUMPRODUCT(IFERROR(${matches.join("*")},0))>1)`;
}

function repeatedCondition(
	formula: string,
	range: RepeatedRange,
): Condition | undefined {
	const second = /^AND\([A-Z]+\d+<>"",\$([A-Z]+)\d+<>""/.exec(formula)?.[1];
	const compareColumn = second
		? parseWorkbookRange(`${second}1`)?.columnStart
		: undefined;
	if (
		compareColumn === range.firstColumn ||
		formula !== repeatedValuesFormula(range, compareColumn)
	)
		return undefined;
	return {
		when: "repeated",
		...(compareColumn === undefined ? {} : { compareColumn }),
	};
}

const OPERATORS: Record<string, OsWorkbookColorRule["when"]> = {
	greaterThan: "greaterThan",
	greaterThanOrEqual: "greaterOrEqual",
	lessThan: "lessThan",
	lessThanOrEqual: "lessOrEqual",
	equal: "equal",
	notEqual: "notEqual",
	between: "between",
	">": "greaterThan",
	">=": "greaterOrEqual",
	"<": "lessThan",
	"<=": "lessOrEqual",
	"=": "equal",
	"<>": "notEqual",
};

/** The looks Excel's color rules point to, by their place in the style table. */
export function differentialLooks(
	styles: XmlElement,
	color: XlsxColor,
): Array<Look | undefined> {
	const list = firstDescendant(styles, "dxfs");
	return (list ? childElements(list, "dxf") : []).map((dxf) => {
		const font = firstChild(dxf, "font"),
			fill = firstChild(dxf, "fill"),
			pattern = fill && firstChild(fill, "patternFill");
		const bold = font && firstChild(font, "b");
		const textColor = color(font && firstChild(font, "color"));
		// A solid fill in a rule keeps its color as the background, unlike in a cell.
		const fillColor = color(
			pattern &&
				(firstChild(pattern, "bgColor") ?? firstChild(pattern, "fgColor")),
		);
		const look: Look = {
			...(textColor ? { textColor } : {}),
			...(fillColor ? { fillColor } : {}),
			...(bold && !/^(0|false)$/i.test(attr(bold, "val") ?? "")
				? { bold: true }
				: {}),
		};
		return Object.keys(look).length ? look : undefined;
	});
}

/** A fixed number or quoted text; anything else needs Excel. */
function constant(formula: string | undefined): string | undefined {
	const text = formula?.trim() ?? "";
	if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text)) return text;
	const quoted = /^"((?:[^"]|"")*)"$/.exec(text)?.[1];
	return quoted?.replaceAll('""', '"').slice(0, 200);
}

function compared(
	when: OsWorkbookColorRule["when"] | undefined,
	first: string | undefined,
	second?: string,
): Condition | undefined {
	if (!when) return undefined;
	if (when === "lessThan" && /^TODAY\(\)$/i.test(first?.trim() ?? ""))
		return { when: "beforeToday" };
	const value = constant(first),
		value2 = constant(second);
	if (value === undefined || (when === "between" && value2 === undefined))
		return undefined;
	return {
		when,
		value,
		...(when === "between" ? { value2 } : {}),
	};
}

function condition(
	attrs: Record<string, string>,
	formulas: string[],
	anchor: string,
): Condition | undefined {
	switch (attrs.type) {
		case "cellIs":
			return compared(
				OPERATORS[attrs.operator ?? ""],
				formulas[0],
				formulas[1],
			);
		case "containsText":
			return attrs.text
				? { when: "contains", value: attrs.text.slice(0, 200) }
				: undefined;
		case "containsBlanks":
			return { when: "empty" };
		case "notContainsBlanks":
			return { when: "notEmpty" };
		case "expression": {
			// The forms Tedix writes, always about the first cell of the range.
			const parts = (formulas[0] ?? "")
				.replace(new RegExp(`"(?:[^"]|"")*"|\\b${anchor}\\b`, "g"), (part) =>
					part === anchor ? "@" : part,
				)
				.trim();
			if (parts === '@=""') return { when: "empty" };
			if (parts === '@<>""') return { when: "notEmpty" };
			const search = /^ISNUMBER\(SEARCH\((".*"),@\)\)$/s.exec(parts)?.[1];
			if (search !== undefined) {
				const value = constant(search)?.replace(/~([?*~])/g, "$1");
				return value ? { when: "contains", value } : undefined;
			}
			const between = /^AND\(ISNUMBER\(@\),@>=([^,]+),@<=([^,]+)\)$/.exec(
				parts,
			);
			if (between) return compared("between", between[1], between[2]);
			const single =
				/^AND\((?:ISNUMBER\(@\)|@<>""),@(<=|>=|<>|<|>|=)(.+)\)$/s.exec(parts) ??
				/^@(=)(".*")$/s.exec(parts);
			return single ? compared(OPERATORS[single[1]!], single[2]) : undefined;
		}
	}
	return undefined;
}

/** One `<cfRule>` without its ranges, or undefined when Tedix has no such rule. */
export function officeColorRule(
	attrs: Record<string, string>,
	formulas: string[],
	anchor: string,
	looks: Array<Look | undefined>,
	repeatedRange?: RepeatedRange,
): (Condition & Look) | undefined {
	const look =
		attrs.dxfId === undefined ? undefined : looks[Number(attrs.dxfId)];
	const repeated =
		attrs.type === "expression" && repeatedRange
			? repeatedCondition(formulas[0]?.trim() ?? "", repeatedRange)
			: undefined;
	const found = look && (repeated ?? condition(attrs, formulas, anchor));
	return found && { ...found, ...look };
}
