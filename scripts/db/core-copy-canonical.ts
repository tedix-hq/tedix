export function canonical(value: unknown): string {
	if (typeof value === "number" && !Number.isFinite(value))
		throw new Error("Non-finite copy value");
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object")
		return `{${Object.entries(value)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
			.join(",")}}`;
	const text = JSON.stringify(value);
	if (text === undefined) throw new Error("Non-JSON copy value");
	return text;
}

export function copiedRowid(column: string, value: unknown) {
	const numeric = typeof value === "string" ? Number(value) : value;
	if (
		typeof numeric !== "number" ||
		!Number.isSafeInteger(numeric) ||
		numeric <= 0
	)
		throw new Error(`Invalid copied rowid for ${column}`);
	return numeric;
}

/**
 * Postgres text and jsonb cannot hold U+0000, which some D1 rows contain.
 * It is dropped before hashing, so the page check compares like with like.
 */
export function withoutNul(value: unknown): unknown {
	if (typeof value === "string")
		return value.includes("\u0000") ? value.replaceAll("\u0000", "") : value;
	if (Array.isArray(value)) return value.map(withoutNul);
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value).map(([k, v]) => [withoutNul(k), withoutNul(v)]),
		);
	return value;
}
