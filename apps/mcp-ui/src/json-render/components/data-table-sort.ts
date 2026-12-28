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

/**
 * Blanks, then numbers by value, then text in natural order. Numbers and text
 * stay in separate groups: collation ignores signs and decimals, so mixing the
 * two rules within one column would give contradictory orders.
 */
function compareValues(left: unknown, right: unknown): number {
	const leftText = String(left ?? "");
	const rightText = String(right ?? "");
	if (leftText !== "" && rightText !== "") {
		const leftIsNumber = isFiniteNumber(left);
		const rightIsNumber = isFiniteNumber(right);
		if (leftIsNumber && rightIsNumber) return left - right;
		if (leftIsNumber) return -1;
		if (rightIsNumber) return 1;
	}
	return leftText.localeCompare(rightText, undefined, { numeric: true });
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

export function sortRows(
	rows: Record<string, unknown>[],
	field: string | null,
	direction: "asc" | "desc",
): Record<string, unknown>[] {
	if (!field) return rows;
	return [...rows].sort((left, right) => {
		const comparison = compareValues(
			getNestedValue(left, field),
			getNestedValue(right, field),
		);
		return direction === "asc" ? comparison : -comparison;
	});
}
