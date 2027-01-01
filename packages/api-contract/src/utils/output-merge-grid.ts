import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsWorkbook } from "@tedix/api-contract/schemas/os-output-workbook";
import { same } from "@tedix/api-contract/utils/output-merge-diff";

type Row = OsWorkbook["sheets"][number]["rows"][number];
type Grid = OsWorkbook["sheets"][number];

/** Different inputs entered at the same position of a populated row. */
export function concurrentCellInputs(
	base: OsOutputContent,
	mine: OsOutputContent,
	theirs: OsOutputContent,
) {
	if (base.kind !== "sheet" || mine.kind !== "sheet" || theirs.kind !== "sheet")
		return [];
	const cells: {
		sheetId: string;
		sheetName: string;
		row: number;
		column: number;
		mine: string;
		theirs: string;
	}[] = [];
	for (const sheet of base.workbook?.sheets ?? []) {
		const left = mine.workbook?.sheets.find(({ id }) => id === sheet.id);
		const right = theirs.workbook?.sheets.find(({ id }) => id === sheet.id);
		const sameLayout = (side: Grid | undefined): side is Grid =>
			!!side &&
			!side.pivot &&
			side.rowLayoutId === sheet.rowLayoutId &&
			side.rows.length >= sheet.rows.length &&
			sheet.columns.every(({ id }, index) => side.columns[index]?.id === id);
		if (sheet.pivot || !sameLayout(left) || !sameLayout(right)) continue;
		for (const [row, line] of sheet.rows.entries()) {
			if (!line.some((cell) => cell?.input)) continue;
			for (const [column, original] of line.entries()) {
				const before = original?.input ?? "";
				const local = left.rows[row]?.[column]?.input ?? "";
				const saved = right.rows[row]?.[column]?.input ?? "";
				if (local !== before && saved !== before && local !== saved)
					cells.push({
						sheetId: sheet.id,
						sheetName: right.name,
						row,
						column,
						mine: local,
						theirs: saved,
					});
			}
		}
	}
	return cells;
}

/** Two edits started filling the same row while it still had no inputs. */
export function concurrentRowEntries(
	base: OsOutputContent,
	mine: OsOutputContent,
	theirs: OsOutputContent,
): { sheetId: string; row: number; cells: Row }[] {
	if (base.kind !== "sheet" || mine.kind !== "sheet" || theirs.kind !== "sheet")
		return [];
	const entries = [];
	for (const sheet of base.workbook?.sheets ?? []) {
		const left = mine.workbook?.sheets.find(({ id }) => id === sheet.id);
		const right = theirs.workbook?.sheets.find(({ id }) => id === sheet.id);
		const sameLayout = (side: Grid) =>
			!side.pivot &&
			side.rowLayoutId === sheet.rowLayoutId &&
			side.rows.length >= sheet.rows.length &&
			side.columns.length === sheet.columns.length &&
			side.columns.every(
				(column, index) => column.id === sheet.columns[index]?.id,
			);
		if (
			sheet.pivot ||
			!left ||
			!right ||
			!sameLayout(left) ||
			!sameLayout(right)
		)
			continue;
		for (
			let row = 0;
			row < Math.min(left.rows.length, right.rows.length);
			row++
		) {
			const cells = left.rows[row]!;
			if (
				!sheet.rows[row]?.some((cell) => cell?.input) &&
				cells.some((cell) => cell?.input) &&
				right.rows[row]!.some((cell) => cell?.input)
			)
				entries.push({ sheetId: sheet.id, row, cells });
		}
	}
	return entries;
}

/**
 * Line up sheets that grew at their edges. A sheet has no fixed size: typing
 * below the last row or right of the last column adds rows and columns to
 * reach that cell. When two people do that, their new rows and columns are
 * the same grid positions, not separate additions to keep one after the
 * other. Where both only edited cells in place and added at the edges, all
 * three copies are filled out to one size, so each cell merges with the cell
 * at the same position. A sheet only one of them grew, or where either side
 * inserted, deleted or moved rows or columns, is left as it is and merges as
 * a sequence.
 */
export function alignGrids(
	base: OsOutputContent,
	mine: OsOutputContent,
	theirs: OsOutputContent,
): [OsOutputContent, OsOutputContent, OsOutputContent] {
	if (
		base.kind !== "sheet" ||
		mine.kind !== "sheet" ||
		theirs.kind !== "sheet" ||
		!base.workbook ||
		!mine.workbook ||
		!theirs.workbook
	)
		return [base, mine, theirs];
	const aligned = new Map<string, [Grid, Grid, Grid]>();
	for (const from of base.workbook.sheets) {
		const left = mine.workbook.sheets.find((sheet) => sheet.id === from.id);
		const right = theirs.workbook.sheets.find((sheet) => sheet.id === from.id);
		if (left && right && (from.pivot || left.pivot || right.pivot)) {
			// Pivot rows and dynamic columns are calculated from the merged source;
			// they are not independent edits to conflict over.
			aligned.set(from.id, [
				from,
				{ ...left, columns: from.columns, rows: from.rows },
				{ ...right, columns: from.columns, rows: from.rows },
			]);
			continue;
		}
		const grids = left && right && alignGrid(from, left, right);
		if (grids) aligned.set(from.id, grids);
	}
	if (aligned.size === 0) return [base, mine, theirs];
	const use = (content: typeof base, side: 0 | 1 | 2) => ({
		...content,
		workbook: {
			...content.workbook!,
			sheets: content.workbook!.sheets.map(
				(sheet) => aligned.get(sheet.id)?.[side] ?? sheet,
			),
		},
	});
	return [use(base, 0), use(mine, 1), use(theirs, 2)];
}

const blank = (cell: Row[number] | undefined) =>
	cell == null ||
	(cell.input === "" &&
		cell.value === null &&
		!cell.format &&
		!cell.exportColumnSpan &&
		!cell.exportRowSpan);
const rowKey = (row: Row) => {
	let end = row.length;
	while (end > 0 && blank(row[end - 1])) end--;
	return JSON.stringify(
		row.slice(0, end).map((cell) => (blank(cell) ? 0 : cell)),
	);
};

/**
 * Whether `side` kept every row and column of `base` where it was: cells
 * edited in place, rows and columns added only after the last one.
 */
function grewInPlace(base: Grid, side: Grid): boolean {
	if (
		side.rows.length < base.rows.length ||
		side.columns.length < base.columns.length ||
		base.columns.some((column, index) => side.columns[index]!.id !== column.id)
	)
		return false;
	const keys = base.rows.map(rowKey);
	const places = new Map<string, number[]>();
	keys.forEach((key, index) =>
		places.set(key, [...(places.get(key) ?? []), index]),
	);
	return base.rows.every((row, index) => {
		const now = side.rows[index]!;
		const key = rowKey(now);
		if (key === keys[index] || key === "[]" || keys[index] === "[]")
			return true;
		// The row is one that used to be somewhere else: rows moved.
		if (places.get(key)?.some((place) => place !== index)) return false;
		// A row that moved and had its formulas rewritten shares little with
		// the row that was here; an edited row still shares most of its cells.
		let kept = 0;
		let changed = 0;
		for (let i = 0; i < Math.max(row.length, now.length); i++) {
			if (blank(row[i]) && blank(now[i])) continue;
			if (same(row[i] ?? null, now[i] ?? null)) kept++;
			else changed++;
		}
		return kept >= changed || kept + changed === 1;
	});
}

function alignGrid(
	base: Grid,
	mine: Grid,
	theirs: Grid,
): [Grid, Grid, Grid] | null {
	const height = Math.max(mine.rows.length, theirs.rows.length);
	const width = Math.max(mine.columns.length, theirs.columns.length);
	// One side growing already merges as a sequence; this is for both.
	const grew = (grid: Grid) =>
		grid.rows.length > base.rows.length ||
		grid.columns.length > base.columns.length;
	if (!grew(mine) || !grew(theirs)) return null;
	if (!grewInPlace(base, mine) || !grewInPlace(base, theirs)) return null;
	// A column both added at one position is one column: it takes their id.
	const columns = (grid: Grid, other: Grid) =>
		Array.from({ length: width }, (_, index) => {
			const column = grid.columns[index] ?? other.columns[index]!;
			const shared = theirs.columns[index] ?? mine.columns[index]!;
			return index < base.columns.length
				? column
				: { ...column, id: shared.id };
		});
	const rows = (grid: Grid) =>
		Array.from({ length: height }, (_, row) =>
			Array.from(
				{ length: width },
				(_, column) => grid.rows[row]?.[column] ?? null,
			),
		);
	return [
		{ ...base, rows: rows(base) },
		{ ...mine, columns: columns(mine, theirs), rows: rows(mine) },
		{ ...theirs, columns: columns(theirs, mine), rows: rows(theirs) },
	];
}
