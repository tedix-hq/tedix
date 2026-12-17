// Cell-reference helpers shared by the host and the sheet client bundle.
// Keep them free of host-only imports (format, os-locale, formula parser):
// scripts/build-sheet-client.ts rejects workbook-formulas in the client.
import type {
	OsWorkbook,
	OsWorkbookCell,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	parseWorkbookRange,
	workbookRangeText,
} from "@tedix/api-contract/utils/os-workbook-pivot";

export function columnIndex(label: string): number {
	let result = 0;
	for (const character of label.replaceAll("$", "").toUpperCase()) {
		result = result * 26 + (character.charCodeAt(0) - 64);
	}
	return result - 1;
}

export function columnLabel(index: number): string {
	let label = "";
	for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26))
		label = String.fromCharCode(65 + ((n - 1) % 26)) + label;
	return label;
}
export function changeSheet(
	workbook: OsWorkbook,
	id: string,
	change: (sheet: OsWorkbookSheet) => OsWorkbookSheet,
): OsWorkbook {
	return {
		...workbook,
		sheets: workbook.sheets.map((sheet) =>
			sheet.id === id ? change(sheet) : sheet,
		),
	};
}
export function emptyCell(): OsWorkbookCell {
	return { input: "", value: null };
}
export function sheetName(prefix: string): string {
	const name = prefix.slice(0, -1);
	return name.startsWith("'") ? name.slice(1, -1).replaceAll("''", "'") : name;
}

// Match whole references, leaving formula strings and identifiers such as LOG10 alone.
export const REFERENCE =
	/("(?:[^"]|"")*")|(?<![\w.])((?:'(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?(\$?[A-Za-z]{1,3}\$?[1-9]\d*)(?::(\$?[A-Za-z]{1,3}\$?[1-9]\d*))?(?![\w.(])/g;
export function rewriteFormula(
	input: string,
	owner: OsWorkbookSheet,
	target: OsWorkbookSheet,
	axis: "row" | "column",
	at: number,
	count: number,
	remove: boolean,
): string {
	if (!input.startsWith("=")) return input;
	const parse = (ref: string) => {
		const [, absoluteColumn, column, absoluteRow, row] =
			/^(\$?)([A-Za-z]+)(\$?)(\d+)$/.exec(ref)!;
		return {
			absoluteColumn,
			column: columnIndex(column!),
			absoluteRow,
			row: Number(row) - 1,
		};
	};
	const render = (ref: ReturnType<typeof parse>, coordinate: number) => {
		const row = axis === "row" ? coordinate : ref.row;
		const column = axis === "column" ? coordinate : ref.column;
		return `${ref.absoluteColumn}${columnLabel(column)}${ref.absoluteRow}${row + 1}`;
	};
	return input.replace(
		REFERENCE,
		(
			whole,
			literal: string | undefined,
			prefix: string | undefined,
			first: string,
			last: string | undefined,
		) => {
			if (
				literal ||
				(prefix
					? sheetName(prefix).toLowerCase() !== target.name.toLowerCase()
					: owner.id !== target.id)
			)
				return whole;
			const a = parse(first);
			const b = last ? parse(last) : a;
			const start = a[axis],
				end = b[axis];
			const shift = (n: number) =>
				n < at ? n : remove ? (n >= at + count ? n - count : null) : n + count;
			if (!last) {
				const next = shift(start);
				return next === null ? "#REF!" : (prefix ?? "") + render(a, next);
			}
			const low = Math.min(start, end),
				high = Math.max(start, end);
			const remainingLow =
				remove && low >= at && low < at + count ? at + count : low;
			const remainingHigh =
				remove && high >= at && high < at + count ? at - 1 : high;
			if (remainingLow > remainingHigh) return "#REF!";
			const lo = shift(remainingLow)!,
				hi = shift(remainingHigh)!;
			return (
				(prefix ?? "") +
				render(a, start <= end ? lo : hi) +
				":" +
				render(b, start <= end ? hi : lo)
			);
		},
	);
}

export function rewriteWorkbookRange(
	input: string,
	axis: "row" | "column",
	at: number,
	count: number,
	remove: boolean,
): string | null {
	const range = parseWorkbookRange(input);
	if (!range) return input;
	const start = axis === "row" ? range.rowStart : range.columnStart;
	const end = axis === "row" ? range.rowEnd : range.columnEnd;
	const shift = (coordinate: number) =>
		coordinate < at
			? coordinate
			: remove
				? coordinate >= at + count
					? coordinate - count
					: null
				: coordinate + count;
	if (start === end) {
		const next = shift(start);
		if (next === null) return null;
		return workbookRangeText({
			...range,
			...(axis === "row"
				? { rowStart: next, rowEnd: next }
				: { columnStart: next, columnEnd: next }),
		});
	}
	const low = Math.min(start, end);
	const high = Math.max(start, end);
	const remainingLow =
		remove && low >= at && low < at + count ? at + count : low;
	const remainingHigh =
		remove && high >= at && high < at + count ? at - 1 : high;
	if (remainingLow > remainingHigh) return null;
	const nextLow = shift(remainingLow);
	const nextHigh = shift(remainingHigh);
	if (nextLow === null || nextHigh === null) return null;
	return workbookRangeText({
		...range,
		...(axis === "row"
			? { rowStart: nextLow, rowEnd: nextHigh }
			: { columnStart: nextLow, columnEnd: nextHigh }),
	});
}

/**
 * Move a formula's relative references by an offset, as copying it to another
 * cell does: `=B2*2` filled one row down is `=B3*2`, `$B$2` stays put, and a
 * reference pushed off the top or left edge becomes `#REF!`.
 */
export function offsetFormula(
	input: string,
	rowOffset: number,
	columnOffset: number,
): string {
	if (!input.startsWith("=")) return input;
	const move = (ref: string) => {
		const [, absoluteColumn, column, absoluteRow, row] =
			/^(\$?)([A-Za-z]+)(\$?)(\d+)$/.exec(ref)!;
		const nextColumn = absoluteColumn
			? columnIndex(column!)
			: columnIndex(column!) + columnOffset;
		const nextRow = absoluteRow ? Number(row) - 1 : Number(row) - 1 + rowOffset;
		if (nextColumn < 0 || nextRow < 0) return null;
		return `${absoluteColumn}${columnLabel(nextColumn)}${absoluteRow}${nextRow + 1}`;
	};
	return input.replace(
		REFERENCE,
		(
			whole,
			literal: string | undefined,
			prefix: string | undefined,
			first: string,
			last: string | undefined,
		) => {
			if (literal) return whole;
			const a = move(first);
			const b = last ? move(last) : a;
			if (a === null || b === null) return "#REF!";
			return `${prefix ?? ""}${a}${last ? `:${b}` : ""}`;
		},
	);
}
