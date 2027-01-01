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

/** A number that carries its display format while the parser evaluates it. */
export class FormattedFormulaNumber {
	constructor(
		readonly value: number,
		readonly format: FormulaValueFormat,
	) {}

	valueOf(): number {
		return this.value;
	}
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
