/** Loose object view of an unknown value; non-objects read as empty. */
import { optionalString } from "@tedix/worker-kit/text";

export type Fields = Record<string, unknown>;

export function fields(value: unknown): Fields {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Fields)
		: {};
}

/** `source[key].id` — the shape every OS mutation returns. */
export function nestedId(source: Fields, key: string): string | undefined {
	return optionalString(fields(source[key]).id);
}

/** Revision number, recorded so a diff can be reconstructed from the trail. */
export function revisionNumber(
	source: Fields,
	key = "revision",
): number | undefined {
	const value = fields(source[key]).revision;
	return typeof value === "number" ? value : undefined;
}
