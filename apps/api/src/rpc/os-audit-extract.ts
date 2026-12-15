/** Loose object view of an unknown value; non-objects read as empty. */
export type Fields = Record<string, unknown>;

export function fields(value: unknown): Fields {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Fields)
		: {};
}

export function text(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** `source[key].id` — the shape every OS mutation returns. */
export function nestedId(source: Fields, key: string): string | undefined {
	return text(fields(source[key]).id);
}

/** Revision number, recorded so a diff can be reconstructed from the trail. */
export function revisionNumber(
	source: Fields,
	key = "revision",
): number | undefined {
	const value = fields(source[key]).revision;
	return typeof value === "number" ? value : undefined;
}
