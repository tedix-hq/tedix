import type { CellPlace } from "../schemas/os-output-comments";
import type {
	OsWorkbook,
	OsWorkbookCell,
	OsWorkbookSheet,
} from "../schemas/os-output-workbook";
import { CELL_REFERENCE, workbookRangeText } from "./os-workbook-pivot";

/** Longest quote of the commented cells. */
const QUOTE_MAX = 500;
/** Cells of a row kept to know it again after it was gone. */
const SIGNATURE_CELLS = 100;
/** Rows changed together with a sort are compared one by one up to this many. */
const LEFTOVER_ROWS = 2_000;

type Row = (OsWorkbookCell | null)[];
type Span = { from: number; to: number };

/** A cell as a person wrote it; references move by themselves and do not count. */
function written(cell: OsWorkbookCell | null | undefined): string {
	const input = cell?.input.trim() ?? "";
	return input.startsWith("=")
		? input
				.replaceAll("#REF!", "\u0001")
				.replace(
					CELL_REFERENCE,
					(_, literal: string | undefined) => literal ?? "\u0001",
				)
		: input;
}

const rowKey = (row: Row | undefined, columns: number[]) => {
	const cells = columns.map((column) => written(row?.[column]));
	return cells.some(Boolean) ? JSON.stringify(cells) : "";
};

/** Short and stable; only ever compared with another one of a row's cells. */
function hash(text: string): string {
	let a = 0x811c9dc5;
	let b = 0x1000193;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		a = Math.imul(a ^ code, 0x1000193);
		b = Math.imul(b + code, 0x5bd1e995) ^ (b >>> 15);
	}
	return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

function signature(sheet: OsWorkbookSheet, row: number) {
	return Object.fromEntries(
		sheet.columns
			.flatMap(({ id }, column) => {
				const text = written(sheet.rows[row]?.[column]);
				return text ? [[id, hash(text)] as const] : [];
			})
			.slice(0, SIGNATURE_CELLS),
	);
}

/** The cells as a comment keeps them: where they are, and what they say. */
export function cellPlaceAt(
	sheet: OsWorkbookSheet,
	rows: Span,
	columns: Span,
): CellPlace {
	let text = "";
	for (let row = rows.from; row <= rows.to && text.length < QUOTE_MAX; row++) {
		const line = [];
		for (let column = columns.from; column <= columns.to; column++) {
			const cell = sheet.rows[row]?.[column];
			line.push(String(cell?.value ?? cell?.input ?? ""));
		}
		text += `${row > rows.from ? "\n" : ""}${line.join("\t").trimEnd()}`;
	}
	return {
		sheetId: sheet.id,
		sheetName: sheet.name,
		range: workbookRangeText({
			rowStart: rows.from,
			rowEnd: rows.to,
			columnStart: columns.from,
			columnEnd: columns.to,
		}),
		text: text.trimEnd().slice(0, QUOTE_MAX),
		firstRow: rows.from,
		lastRow: rows.to,
		firstColumnId: sheet.columns[columns.from]!.id,
		lastColumnId: sheet.columns[columns.to]!.id,
		first: signature(sheet, rows.from),
		last: rows.to === rows.from ? {} : signature(sheet, rows.to),
	};
}

type RowMatch = {
	/** Per row before: the row it is now, or -1. */
	now: Int32Array;
	/** Every row that is not blank was found unchanged somewhere. */
	complete: boolean;
	moved: number;
	/** The row now, or -1 when it was deleted or cannot be told for certain. */
	place: (row: number) => number;
};

/**
 * Which row became which. Rows are the same when their cells are; an edited
 * row is the same one while its neighbours say so.
 */
function matchRows(
	before: Row[],
	after: Row[],
	columnsBefore: number[],
	columnsAfter: number[],
): RowMatch {
	const a = before.map((row) => rowKey(row, columnsBefore));
	const b = after.map((row) => rowKey(row, columnsAfter));
	const now = new Int32Array(a.length).fill(-1);
	const was = new Int32Array(b.length).fill(-1);
	const link = (i: number, j: number) => {
		now[i] = j;
		was[j] = i;
	};
	let top = 0;
	while (top < a.length && top < b.length && a[top] === b[top]) {
		link(top, top);
		top++;
	}
	let ends = 0;
	while (
		ends < Math.min(a.length, b.length) - top &&
		a[a.length - 1 - ends] === b[b.length - 1 - ends]
	) {
		link(a.length - 1 - ends, b.length - 1 - ends);
		ends++;
	}
	// What is still where it was did not move, however often it occurs.
	if (a.length === b.length)
		for (let i = top; i < a.length - ends; i++) if (a[i] === b[i]) link(i, i);
	const left = (keys: string[], found: Int32Array) => {
		const places = new Map<string, number[]>();
		keys.forEach((key, index) => {
			if (!key || found[index]! >= 0) return;
			const list = places.get(key);
			if (list) list.push(index);
			else places.set(key, [index]);
		});
		return places;
	};
	const free = left(b, was);
	for (const [key, rows] of left(a, now)) {
		const places = free.get(key);
		// Equal rows keep their order in a sort. When one of them was added or
		// deleted, only the rows beside them tell which is which.
		if (places?.length === rows.length)
			rows.forEach((row, index) => link(row, places[index]!));
	}
	const beside = (i: number, by: 1 | -1) => {
		const j = now[i - by]! + by;
		if (now[i]! < 0 && now[i - by]! >= 0 && was[j] === -1 && a[i] === b[j])
			link(i, j);
	};
	for (let i = 1; i < a.length; i++) beside(i, 1);
	for (let i = a.length - 2; i >= 0; i--) beside(i, -1);

	const cellsEqual = (i: number, j: number) => {
		let equal = 0;
		let filled = 0;
		columnsBefore.forEach((column, index) => {
			const text = written(before[i]?.[column]);
			if (!text) return;
			filled++;
			if (text === written(after[j]?.[columnsAfter[index]!])) equal++;
		});
		return { equal, filled };
	};
	/** The row an edited one is now: in its place, or the only one like it. */
	const edited = (row: number): number => {
		let from = row;
		while (from > 0 && now[from - 1]! < 0) from--;
		let to = row;
		while (to < a.length - 1 && now[to + 1]! < 0) to++;
		const start = from ? now[from - 1]! + 1 : 0;
		const end = to < a.length - 1 ? now[to + 1]! - 1 : b.length - 1;
		if (end - start === to - from) {
			let empty = true;
			for (let j = start; j <= end && empty; j++) empty = was[j] === -1;
			if (empty) {
				const place = start + row - from;
				const { equal, filled } = cellsEqual(row, place);
				if (from === to || equal > 0 || filled <= 1) return place;
			}
		}
		const rows = (found: Int32Array, keys: string[]) => {
			const list: number[] = [];
			found.forEach((at, index) => {
				if (at < 0 && keys[index]) list.push(index);
			});
			return list;
		};
		const freeNow = rows(was, b);
		const freeBefore = rows(now, a);
		if (freeNow.length > LEFTOVER_ROWS || freeBefore.length > LEFTOVER_ROWS)
			return -1;
		let best = -1;
		let most = 0;
		let tied = false;
		for (const place of freeNow) {
			const { equal, filled } = cellsEqual(row, place);
			if (equal * 2 < filled || equal < 1) continue;
			if (equal > most) {
				best = place;
				most = equal;
				tied = false;
			} else if (equal === most) tied = true;
		}
		if (best < 0 || tied) return -1;
		// Another row that fits it as well may be the one it was.
		return freeBefore.some(
			(other) => other !== row && cellsEqual(other, best).equal >= most,
		)
			? -1
			: best;
	};
	let complete = true;
	let moved = 0;
	now.forEach((place, row) => {
		if (place < 0 && a[row]) complete = false;
		else if (place >= 0 && place !== row) moved++;
	});
	const alike = (keys: string[], row: number) => {
		let size = 1;
		while (keys[row - size] === keys[row]) size++;
		for (let next = row + 1; keys[next] === keys[row]; next++) size++;
		return size;
	};
	const place = (row: number) => {
		const found = now[row]!;
		if (found < 0) return edited(row);
		// One of several equal rows was deleted; nothing says which.
		return a[row] && alike(b, found) < alike(a, row) ? -1 : found;
	};
	return { now, complete, moved, place };
}

/**
 * The columns that changed beside others that did not: a sort of a part of the
 * sheet moves only their cells. Null when the whole rows tell enough.
 */
function changedPart(
	before: OsWorkbookSheet,
	after: OsWorkbookSheet,
	common: { before: number; after: number }[],
	column: number,
) {
	if (before.rows.length !== after.rows.length) return null;
	const states = common.map((pair) => {
		let filled = false;
		for (let row = 0; row < before.rows.length; row++) {
			const text = written(before.rows[row]?.[pair.before]);
			filled ||= text !== "";
			if (text !== written(after.rows[row]?.[pair.after])) return "changed";
		}
		return filled ? "same" : "blank";
	});
	const at = common.findIndex((pair) => pair.before === column);
	if (states[at] !== "changed" || !states.includes("same")) return null;
	let from = at;
	while (from > 0 && states[from - 1] === "changed") from--;
	let to = at;
	while (to < states.length - 1 && states[to + 1] === "changed") to++;
	const apart =
		(from === 0 || states[from - 1] === "blank") &&
		(to === states.length - 1 || states[to + 1] === "blank");
	return { columns: common.slice(from, to + 1), apart };
}

/** Finds rows that were gone and came back, by what they said. */
function returned(sheet: OsWorkbookSheet, place: CellPlace): Span | null {
	const wanted = Object.entries(place.first);
	if (!wanted.length) return null;
	const index = new Map(sheet.columns.map(({ id }, column) => [id, column]));
	const says = (row: number, cells: Record<string, string>) =>
		Object.entries(cells).every(([id, value]) => {
			const column = index.get(id);
			const text =
				column === undefined ? "" : written(sheet.rows[row]?.[column]);
			return text !== "" && hash(text) === value;
		});
	const size = place.lastRow - place.firstRow;
	const fits = (row: number) =>
		says(row, place.first) && (!size || says(row + size, place.last));
	const found: number[] = [];
	for (let row = 0; row < sheet.rows.length && found.length < 2; row++)
		if (fits(row)) found.push(row);
	const only = found.length === 1 ? found[0]! : -1;
	if (only < 0 || (wanted.length < 2 && only !== place.firstRow)) return null;
	return { from: only, to: only + size };
}

/**
 * Where commented cells are after a sheet changed, whoever changed it: an
 * edit leaves them in place, and they go along when rows or columns are
 * inserted, deleted or sorted. Null when that is not certain.
 *
 * `present` is false for cells that were gone before; they are only taken for
 * the same again when their row says exactly what it did. So are cells whose
 * earlier sheet is no longer kept.
 */
export function followCells(
	before: OsWorkbook | undefined,
	after: OsWorkbook,
	present: boolean,
	place: CellPlace,
): CellPlace | null {
	const sheet = after.sheets.find(({ id }) => id === place.sheetId);
	if (!sheet) return null;
	const at = (list: OsWorkbookSheet, id: string) =>
		list.columns.findIndex((column) => column.id === id);
	const old = before?.sheets.find(({ id }) => id === place.sheetId);

	let columns: Span | null = null;
	if (old && present) {
		const from = at(old, place.firstColumnId);
		const to = at(old, place.lastColumnId);
		const kept = old.columns
			.slice(from, to + 1)
			.map(({ id }) => at(sheet, id))
			.filter((column) => column >= 0);
		if (from >= 0 && to >= from && kept.length)
			columns = { from: Math.min(...kept), to: Math.max(...kept) };
	} else {
		const from = at(sheet, place.firstColumnId);
		const to = at(sheet, place.lastColumnId);
		if (from >= 0 && to >= from) columns = { from, to };
	}
	if (!columns) return null;

	const rows =
		old && present ? followRows(old, sheet, place) : returned(sheet, place);
	return rows && cellPlaceAt(sheet, rows, columns);
}

function followRows(
	before: OsWorkbookSheet,
	after: OsWorkbookSheet,
	place: CellPlace,
): Span | null {
	const { firstRow, lastRow } = place;
	if (before.rows === after.rows) return { from: firstRow, to: lastRow };
	const position = new Map(after.columns.map(({ id }, index) => [id, index]));
	const common = before.columns.flatMap(({ id }, index) => {
		const now = position.get(id);
		return now === undefined ? [] : [{ before: index, after: now }];
	});
	const pick = (list: typeof common) =>
		[list.map((pair) => pair.before), list.map((pair) => pair.after)] as const;
	const [was, now] = pick(common);
	if (before.rows.length === after.rows.length) {
		let still = true;
		for (let row = firstRow; row <= lastRow && still; row++)
			still =
				before.rows[row] === after.rows[row] ||
				rowKey(before.rows[row], was) === rowKey(after.rows[row], now);
		if (still) return { from: firstRow, to: lastRow };
	}
	const column = before.columns.findIndex(
		({ id }) => id === place.firstColumnId,
	);
	const part = changedPart(before, after, common, column);
	let match = part
		? matchRows(before.rows, after.rows, ...pick(part.columns))
		: undefined;
	// Cells beside unchanged ones were retyped, unless they plainly traded
	// places, as when a selection inside a table is sorted.
	if (!match || !(match.complete && (part!.apart || match.moved > 2)))
		match = matchRows(before.rows, after.rows, was, now);

	const places = new Set<number>();
	for (let row = firstRow; row <= lastRow; row++) {
		// Below the last row there is nothing yet, and nothing moves.
		const found = row >= before.rows.length ? row : match.place(row);
		if (found >= 0) places.add(found);
	}
	if (!places.size) return null;
	let from = Infinity;
	let to = -1;
	for (const row of places) {
		from = Math.min(from, row);
		to = Math.max(to, row);
	}
	if (to - from + 1 > places.size) {
		// Rows added in between belong to the range now; rows sorted in between
		// tore it apart.
		for (let row = 0; row < match.now.length; row++) {
			const found = match.now[row]!;
			if ((row < firstRow || row > lastRow) && found >= from && found <= to)
				return null;
		}
	}
	return { from, to };
}
