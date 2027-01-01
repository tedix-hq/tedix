const DATE_FUNCTIONS = new Set([
	"DATE",
	"DATEVALUE",
	"EDATE",
	"EOMONTH",
	"TODAY",
	"WORKDAY",
	"WORKDAY.INTL",
]);

export type FormulaValueFormat = "date" | "datetime" | "duration";

export function dateFunctionFormat(
	name: string,
): "date" | "datetime" | undefined {
	if (DATE_FUNCTIONS.has(name)) return "date";
	return name === "NOW" ? "datetime" : undefined;
}

/** A number that carries its format and signed date counts during evaluation. */
export class FormattedFormulaNumber {
	constructor(
		readonly value: number,
		readonly format: FormulaValueFormat | undefined,
		readonly dateCount = format === "date" || format === "datetime" ? 1 : 0,
		readonly datetimeCount = format === "datetime" ? 1 : 0,
	) {}

	valueOf(): number {
		return this.value;
	}
}

export function carryFormulaDateCounts(
	value: unknown,
	operator: "+" | "-",
	left: unknown,
	right: unknown,
): unknown {
	if (typeof value !== "number" || !Number.isFinite(value)) return value;
	const lhs = left instanceof FormattedFormulaNumber ? left : undefined;
	const rhs = right instanceof FormattedFormulaNumber ? right : undefined;
	const sign = operator === "+" ? 1 : -1;
	const dateCount = (lhs?.dateCount ?? 0) + sign * (rhs?.dateCount ?? 0);
	const datetimeCount =
		(lhs?.datetimeCount ?? 0) + sign * (rhs?.datetimeCount ?? 0);
	if (dateCount === 0 && datetimeCount === 0) return value;
	// Keep the counts even when this intermediate result has no date format.
	const format =
		dateCount === 1 ? (datetimeCount ? "datetime" : "date") : undefined;
	return new FormattedFormulaNumber(value, format, dateCount, datetimeCount);
}

export function formulaOperand(value: unknown): unknown {
	if (value instanceof FormattedFormulaNumber) return value.value;
	if (Array.isArray(value)) return value.map(formulaOperand);
	return value;
}

export function formattedFormulaNumber(
	value: unknown,
	format: FormulaValueFormat | undefined,
): unknown {
	if (!format || typeof value !== "number" || !Number.isFinite(value))
		return value;
	return new FormattedFormulaNumber(value, format);
}
