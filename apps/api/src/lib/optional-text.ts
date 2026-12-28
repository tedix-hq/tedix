/** A stored field when it holds text; anything else counts as absent. */
export const optionalText = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;
