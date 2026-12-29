import type {
	OsSheetCell,
	OsWorkbookCell,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { workbookDateInputSerial } from "@tedix/api-contract/utils/workbook-number-format";
import { MAIN_NS, REL_NS } from "./xlsx-namespaces";
import {
	columnName,
	sheetName,
	type NormalizedSheet,
} from "./xlsx-sheet-model";
import type { StyleTable } from "./xlsx-styles";
import { xmlEscape } from "./zip";

// The grid's reference grammar (apps/os/src/lib/workbook-formulas.ts): string
// literals stay untouched, and identifiers such as LOG10 are not references.
const REFERENCE =
	/("(?:[^"]|"")*")|(?<![\w.])((?:'(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?(\$?[A-Za-z]{1,3}\$?)([1-9]\d*)(?::(\$?[A-Za-z]{1,3}\$?)([1-9]\d*))?(?![\w.(])/g;

/**
 * The grid numbers its first data row 1, but the file spends row 1 on the
 * column labels. Move every row reference into a labelled sheet down by one,
 * as Excel does when a row is inserted above the data.
 */
function shiftFormulaForHeader(
	formula: string,
	ownSheet: string,
	headerRows: ReadonlyMap<string, number>,
): string {
	return formula.replace(
		REFERENCE,
		(
			whole,
			literal: string | undefined,
			prefix: string | undefined,
			firstColumn: string,
			firstRow: string,
			lastColumn: string | undefined,
			lastRow: string | undefined,
		) => {
			if (literal) return whole;
			const target = prefix
				? sheetName(
						prefix
							.slice(0, -1)
							.replace(/^'(.*)'$/, "$1")
							.replaceAll("''", "'"),
						"",
					)
				: ownSheet;
			const offset = headerRows.get(target.toLowerCase()) ?? 0;
			if (offset === 0) return whole;
			const first = `${firstColumn}${Number(firstRow) + offset}`;
			return `${prefix ?? ""}${first}${
				lastColumn ? `:${lastColumn}${Number(lastRow) + offset}` : ""
			}`;
		},
	);
}

/** One `<c>` element, or "" for a cell the sheet should simply not carry. */
function cellXml(
	reference: string,
	styleIndex: number,
	cell: OsWorkbookCell | null,
	shiftFormula: (formula: string) => string,
): string {
	if (!cell) return "";
	const style = styleIndex > 0 ? ` s="${styleIndex}"` : "";
	const input = cell.input ?? "";
	if (input.startsWith("=") && cell.format?.numberFormat !== "text") {
		const formula = xmlEscape(shiftFormula(input.slice(1)));
		// The cached value is what a reader shows before it recalculates; a
		// string result needs `t="str"` or Excel reads it as a number.
		const cached = cachedValueXml(cell.value);
		return `<c r="${reference}"${style}${cached.type}><f>${formula}</f>${cached.value}</c>`;
	}
	return literalCellXml(
		reference,
		style,
		cell.format?.numberFormat === "text"
			? cell.input
			: (workbookDateInputSerial(input, cell.format) ?? cell.value),
	);
}

function cachedValueXml(value: OsSheetCell): { type: string; value: string } {
	if (typeof value === "number" && Number.isFinite(value)) {
		return { type: "", value: `<v>${value}</v>` };
	}
	if (typeof value === "boolean") {
		return { type: ' t="b"', value: `<v>${value ? 1 : 0}</v>` };
	}
	if (typeof value === "string" && value.length > 0) {
		return { type: ' t="str"', value: `<v>${xmlEscape(value)}</v>` };
	}
	return { type: "", value: "" };
}

function literalCellXml(
	reference: string,
	style: string,
	value: OsSheetCell,
): string {
	if (value === null || value === undefined) {
		// An empty cell still needs its element when it carries formatting,
		// otherwise the fill or number format would be lost.
		return style ? `<c r="${reference}"${style}/>` : "";
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) {
			return `<c r="${reference}"${style} t="e"><v>#NUM!</v></c>`;
		}
		return `<c r="${reference}"${style}><v>${value}</v></c>`;
	}
	if (typeof value === "boolean") {
		return `<c r="${reference}"${style} t="b"><v>${value ? 1 : 0}</v></c>`;
	}
	return (
		`<c r="${reference}"${style} t="inlineStr"><is><t xml:space="preserve">` +
		`${xmlEscape(value)}</t></is></c>`
	);
}

export function worksheetXml(
	sheet: NormalizedSheet,
	styles: StyleTable,
	headerRows: ReadonlyMap<string, number>,
	hasDrawing: boolean,
): string {
	const shiftFormula = (formula: string) =>
		shiftFormulaForHeader(formula, sheet.name, headerRows);
	const width = Math.max(
		sheet.columns.length,
		...sheet.rows.map((row) => row.length),
		1,
	);
	const rowsXml: string[] = [];
	const merges: string[] = [];
	const headerCount = sheet.headers.length > 0 ? 1 : 0;
	if (headerCount) {
		const header = sheet.headers
			.map((label, index) =>
				label === null
					? ""
					: literalCellXml(`${columnName(index)}1`, ' s="1"', label),
			)
			.join("");
		rowsXml.push(`<row r="1">${header}</row>`);
	}
	const firstDataRow = 1 + headerCount;
	for (const [rowIndex, row] of sheet.rows.entries()) {
		const reference = firstDataRow + rowIndex;
		// Keep covered cells visible if someone supplies a value or formula
		// after import. Other anchors also block a merge to avoid overlaps.
		let nextOccupied = width;
		for (let column = row.length - 1; column >= 0; column--) {
			const cell = row[column];
			if (!cell) continue;
			const span = cell.exportColumnSpan;
			if (span !== undefined) {
				const last = column + span - 1;
				if (last < nextOccupied)
					merges.push(
						`<mergeCell ref="${columnName(column)}${reference}:${columnName(last)}${reference}"/>`,
					);
			}
			if (span !== undefined || cell.input || cell.value != null)
				nextOccupied = column;
		}
		const cells = row
			.map((cell, columnIndex) =>
				cellXml(
					`${columnName(columnIndex)}${reference}`,
					styles.indexFor(cell?.format),
					cell ?? null,
					shiftFormula,
				),
			)
			.join("");
		if (cells.length > 0) rowsXml.push(`<row r="${reference}">${cells}</row>`);
	}

	const lastRow = firstDataRow + sheet.rows.length - 1;
	const dimension = `<dimension ref="A1:${columnName(width - 1)}${Math.max(lastRow, 1)}"/>`;

	const ySplit = sheet.frozenRows + headerCount;
	const xSplit = sheet.frozenColumns;
	const pane =
		ySplit > 0 || xSplit > 0
			? `<pane${xSplit > 0 ? ` xSplit="${xSplit}"` : ""}${
					ySplit > 0 ? ` ySplit="${ySplit}"` : ""
				} topLeftCell="${columnName(xSplit)}${ySplit + 1}" activePane="bottomRight" state="frozen"/>`
			: "";
	const cols =
		sheet.columns.length > 0
			? `<cols>${sheet.columns
					.map(
						(column, index) =>
							`<col min="${index + 1}" max="${index + 1}" width="${(
								column.width / 7
							).toFixed(2)}" customWidth="1"/>`,
					)
					.join("")}</cols>`
			: "";

	return (
		`<worksheet xmlns="${MAIN_NS}" xmlns:r="${REL_NS}">` +
		dimension +
		`<sheetViews><sheetView workbookViewId="0">${pane}</sheetView></sheetViews>` +
		'<sheetFormatPr defaultRowHeight="15"/>' +
		cols +
		`<sheetData>${rowsXml.join("")}</sheetData>` +
		(merges.length
			? `<mergeCells count="${merges.length}">${merges.join("")}</mergeCells>`
			: "") +
		(hasDrawing ? '<drawing r:id="rId1"/>' : "") +
		"</worksheet>"
	);
}
