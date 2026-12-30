import type { OsWorkbookSheet } from "../schemas/os-output-workbook";

type SheetFilter = NonNullable<OsWorkbookSheet["filter"]>;

/** A computed spreadsheet error such as `#DIV/0!`, `#REF!` or `#CYCLE!`. */
export function isErrorValue(value: unknown): boolean {
	return typeof value === "string" && /^#[A-Z0-9/]+[!?]$/.test(value);
}

/** A cell's value as a filter compares it: n:12, s:text, b:1, e:#N/A, or z: for blank. */
export function filterToken(
	cell: { value?: unknown; input?: string } | null | undefined,
): string {
	const value = cell?.value;
	if (value === null || value === undefined || value === "")
		return cell?.input && !cell.input.startsWith("=")
			? `s:${cell.input}`
			: "z:";
	if (isErrorValue(value)) return `e:${value}`;
	if (typeof value === "number") return `n:${value}`;
	if (typeof value === "boolean") return `b:${value ? "1" : "0"}`;
	return `s:${String(value)}`;
}

export function filterEnd(rowCount: number, filter: SheetFilter): number {
	return Math.min(filter.endRow, rowCount - 1);
}

export function hiddenFilterRows(
	filter: SheetFilter,
	rowCount: number,
	tokenAt: (row: number, column: number) => string,
): Set<number> {
	const hidden = new Set<number>();
	const rules = Object.entries(filter.criteria)
		.filter(([, tokens]) => tokens.length)
		.map(([column, tokens]) => [Number(column), new Set(tokens)] as const);
	if (!rules.length) return hidden;
	for (let row = filter.row + 1; row <= filterEnd(rowCount, filter); row++) {
		if (rules.some(([column, tokens]) => !tokens.has(tokenAt(row, column))))
			hidden.add(row);
	}
	return hidden;
}

/** Table rows the sheet's filter hides: a filtered column's value is not chosen. */
export function filteredRows({
	filter,
	rows,
}: Pick<OsWorkbookSheet, "filter" | "rows">): Set<number> {
	return filter
		? hiddenFilterRows(filter, rows.length, (row, column) =>
				filterToken(rows[row]?.[column]),
			)
		: new Set();
}

/** Both manually hidden rows and rows omitted by the current filter. */
export function invisibleRows(
	sheet: Pick<OsWorkbookSheet, "filter" | "rows" | "hiddenRows">,
): Set<number> {
	const hidden = filteredRows(sheet);
	for (const row of sheet.hiddenRows ?? []) hidden.add(row);
	return hidden;
}
