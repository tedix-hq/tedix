export function getNestedValue(
	row: Record<string, unknown>,
	path: string,
): unknown {
	let current: unknown = row;
	for (const key of path.split(".")) {
		if (current == null || typeof current !== "object") return undefined;
		current = (current as Record<string, unknown>)[key];
	}
	return current;
}

export function sortRows(
	rows: Record<string, unknown>[],
	field: string | null,
	direction: "asc" | "desc",
): Record<string, unknown>[] {
	if (!field) return rows;
	return [...rows].sort((left, right) => {
		const leftValue = getNestedValue(left, field);
		const rightValue = getNestedValue(right, field);
		const comparison = String(leftValue ?? "").localeCompare(
			String(rightValue ?? ""),
			undefined,
			{ numeric: true },
		);
		return direction === "asc" ? comparison : -comparison;
	});
}
