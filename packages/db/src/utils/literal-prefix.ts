import { and, gte, lt, type SQLWrapper } from "drizzle-orm";

/** Exclusive UTF-8/BINARY upper bound; carry past the last Unicode scalar. */
export function prefixUpperBound(prefix: string): string | undefined {
	const points = Array.from(prefix);
	for (let i = points.length - 1; i >= 0; i--) {
		const point = points[i]!.codePointAt(0)!;
		if (point === 0x10ffff) continue;
		const next = point === 0xd7ff ? 0xe000 : point + 1;
		return points.slice(0, i).join("") + String.fromCodePoint(next);
	}
	return undefined;
}

/** IDs are literal, case-sensitive strings, not SQL LIKE patterns. */
export function literalPrefixRange(column: SQLWrapper, prefix: string) {
	const upper = prefixUpperBound(prefix);
	return and(
		gte(column, prefix),
		upper === undefined ? undefined : lt(column, upper),
	);
}
