/**
 * Small text reads shared by every workspace. Each helper owns one behaviour;
 * variants that strip markup, keep line breaks or throw stay with their callers.
 */

/** `text` with each run of whitespace as one space, cut to `limit` with "…". */
export function oneLine(text: string, limit = Number.POSITIVE_INFINITY) {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/** A non-empty string exactly as given, or `undefined`. */
export function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A string without surrounding whitespace, or `undefined` when none is left. */
export function trimmedString(value: unknown): string | undefined {
	return typeof value === "string" ? optionalString(value.trim()) : undefined;
}
