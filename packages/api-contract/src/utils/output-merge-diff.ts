import type { JsonValue } from "../schemas/common";

export type Json = JsonValue | undefined;
export type Hunk = { start: number; end: number; items: Json[] };

/** Sequence merges beyond this many base × side items stay conflicts. */
const SEQUENCE_LIMIT = 1_000_000;

function key(value: Json): string {
	return value === undefined ? "\u0000" : JSON.stringify(value);
}

export function same(a: Json, b: Json): boolean {
	return a === b || key(a) === key(b);
}

/** The changed ranges that turn `base` into `next`, by longest common subsequence. */
export function hunks(base: JsonValue[], next: JsonValue[]): Hunk[] | null {
	if (base.length * next.length > SEQUENCE_LIMIT) return null;
	const a = base.map(key);
	const b = next.map(key);
	const table = Array.from(
		{ length: a.length + 1 },
		() => new Uint32Array(b.length + 1),
	);
	for (let i = a.length - 1; i >= 0; i--)
		for (let j = b.length - 1; j >= 0; j--)
			table[i]![j] =
				a[i] === b[j]
					? table[i + 1]![j + 1]! + 1
					: Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
	const result: Hunk[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length || j < b.length) {
		if (i < a.length && j < b.length && a[i] === b[j]) {
			i++;
			j++;
			continue;
		}
		const start = i;
		const items: Json[] = [];
		while (i < a.length || j < b.length) {
			if (i < a.length && j < b.length && a[i] === b[j]) break;
			// On a tie, delete before inserting, so a changed item reads as a
			// replacement in place rather than an insert next to a removal.
			if (
				j < b.length &&
				(i === a.length || table[i]![j + 1]! > table[i + 1]![j]!)
			)
				items.push(next[j++]);
			else i++;
		}
		result.push({ start, end: i, items });
	}
	return result;
}
