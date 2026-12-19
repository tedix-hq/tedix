import {
	type CodeModeTruncationOptions,
	shapeBoundedCodeModeResult,
	stringifyBoundedCodeModeResult,
} from "./bounded-result";

/** `null` means a machine caller (a skill workflow) that receives the full result. */
export type CodeResultBudget = CodeModeTruncationOptions | undefined | null;

/**
 * Preserve values within budget and return an explicit truncation envelope
 * for oversized model results so parsers can detect partial values.
 */
export function shapeModelResult(
	value: unknown,
	budget: CodeResultBudget,
): unknown {
	return budget === null ? value : shapeBoundedCodeModeResult(value, budget);
}

export function stringifyModelResult(
	value: unknown,
	budget: CodeResultBudget,
): string {
	if (budget !== null) return stringifyBoundedCodeModeResult(value, budget);
	return typeof value === "string"
		? value
		: (JSON.stringify(value) ?? "undefined");
}
