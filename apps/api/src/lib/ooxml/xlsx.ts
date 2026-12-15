/**
 * `.xlsx` (SpreadsheetML) written straight from a sheet output's content model.
 *
 * The point of this path is that a spreadsheet leaves Tedix as a spreadsheet:
 * typed cells, the author's formulas, every sheet of a workbook, its frozen
 * panes and its column widths. A screenshot or a printed page carries none of
 * that, which is why the export cannot go through Browser Rendering.
 */

import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type {
	OsSheetCell,
	OsWorkbookCell,
	OsWorkbookChart,
	OsWorkbookCellFormat,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	workbookExcelNumberFormat,
	type WorkbookNumberContext,
} from "@tedix/api-contract/utils/workbook-number-format";
import { createZip, relationships, xmlEscape, xmlPart } from "./zip";

type SheetContent = Extract<OsOutputContent, { kind: "sheet" }>;

const MAIN_NS =
	"http://schemas.openxmlformats.org/spreadsheetml/2006/main" as const;
const REL_NS =
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships" as const;
const DRAWING_NS =
	"http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing";
const DRAWING_MAIN_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
const CHART_NS = "http://schemas.openxmlformats.org/drawingml/2006/chart";

/** A1-style column name for a zero-based column index. */
function columnName(index: number): string {
	let name = "";
	let cursor = index;
	while (cursor >= 0) {
		name = String.fromCharCode(65 + (cursor % 26)) + name;
		cursor = Math.floor(cursor / 26) - 1;
	}
	return name;
}

/**
 * Excel refuses `[]:*?/\` in a sheet name, caps it at 31 characters, and
 * refuses an empty one.
 */
function sheetName(raw: string, fallback: string): string {
	const cleaned = raw
		.replace(/[[\]:*?/\\]/g, " ")
		.trim()
		.slice(0, 31);
	return cleaned.length > 0 ? cleaned : fallback;
}

/** `#rrggbb` (or `rrggbb`) to the ARGB hex an OOXML color attribute wants. */
function argb(color: string | undefined): string | undefined {
	if (!color) return undefined;
	const match = /^#?([0-9a-f]{6})$/i.exec(color.trim());
	return match ? `FF${match[1]!.toUpperCase()}` : undefined;
}

/**
 * The style table. Index 0 is the default cell and index 1 is the bold header
 * row; every distinct cell format in the workbook is interned after those.
 */
class StyleTable {
	constructor(private context: WorkbookNumberContext) {}
	private numberFormats: string[] = [];
	private fonts = [
		'<font><sz val="11"/><color theme="1"/><name val="Calibri"/></font>',
		'<font><b/><sz val="11"/><color theme="1"/><name val="Calibri"/></font>',
	];
	// Indices 0 and 1 are reserved by the format: Excel rejects a fills table
	// that does not begin with `none` and `gray125`.
	private fills = [
		'<fill><patternFill patternType="none"/></fill>',
		'<fill><patternFill patternType="gray125"/></fill>',
	];
	private xfs = [
		'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
		'<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>',
	];
	private interned = new Map<string, number>();

	/** Style index for a cell format, creating the font/fill/xf if needed. */
	indexFor(format: OsWorkbookCellFormat | undefined): number {
		if (!format) return 0;
		const key = JSON.stringify([
			format.bold ?? false,
			format.italic ?? false,
			format.underline ?? false,
			format.strike ?? false,
			format.textColor ?? "",
			format.fillColor ?? "",
			format.horizontalAlign ?? "",
			format.wrap ?? false,
			format.numberFormat ?? "",
			format.decimals ?? null,
			format.fontSize ?? null,
		]);
		const existing = this.interned.get(key);
		if (existing !== undefined) return existing;

		const textArgb = argb(format.textColor);
		const fontParts = [
			format.bold ? "<b/>" : "",
			format.italic ? "<i/>" : "",
			format.underline ? "<u/>" : "",
			format.strike ? "<strike/>" : "",
			`<sz val="${format.fontSize === undefined ? 11 : format.fontSize * 0.75}"/>`,
			textArgb ? `<color rgb="${textArgb}"/>` : '<color theme="1"/>',
			'<name val="Calibri"/>',
		].join("");
		const fontId = this.fonts.push(`<font>${fontParts}</font>`) - 1;

		const fillArgb = argb(format.fillColor);
		const fillId = fillArgb
			? this.fills.push(
					`<fill><patternFill patternType="solid"><fgColor rgb="${fillArgb}"/><bgColor indexed="64"/></patternFill></fill>`,
				) - 1
			: 0;

		const code = workbookExcelNumberFormat(format, this.context);
		let numFmtId = 0;
		if (code !== "General") {
			let index = this.numberFormats.indexOf(code);
			if (index < 0) index = this.numberFormats.push(code) - 1;
			numFmtId = 164 + index;
		}
		const alignment =
			format.horizontalAlign || format.wrap
				? `<alignment${format.horizontalAlign ? ` horizontal="${format.horizontalAlign}"` : ""}${
						format.wrap ? ' wrapText="1"' : ""
					}/>`
				: "";
		const attrs = [
			`numFmtId="${numFmtId}"`,
			`fontId="${fontId}"`,
			`fillId="${fillId}"`,
			'borderId="0"',
			'xfId="0"',
			'applyFont="1"',
			fillId > 0 ? 'applyFill="1"' : "",
			numFmtId > 0 ? 'applyNumberFormat="1"' : "",
			alignment ? 'applyAlignment="1"' : "",
		]
			.filter(Boolean)
			.join(" ");
		const index =
			this.xfs.push(
				alignment ? `<xf ${attrs}>${alignment}</xf>` : `<xf ${attrs}/>`,
			) - 1;
		this.interned.set(key, index);
		return index;
	}

	render(): string {
		return (
			`<styleSheet xmlns="${MAIN_NS}">` +
			`<numFmts count="${this.numberFormats.length}">${this.numberFormats.map((code, index) => `<numFmt numFmtId="${164 + index}" formatCode="${xmlEscape(code)}"/>`).join("")}</numFmts>` +
			`<fonts count="${this.fonts.length}">${this.fonts.join("")}</fonts>` +
			`<fills count="${this.fills.length}">${this.fills.join("")}</fills>` +
			'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
			'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
			`<cellXfs count="${this.xfs.length}">${this.xfs.join("")}</cellXfs>` +
			'<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
			"</styleSheet>"
		);
	}
}

// The grid's reference grammar (apps/os/src/lib/workbook-structure.ts): string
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
		cell.format?.numberFormat === "text" ? cell.input : cell.value,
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

interface NormalizedSheet {
	name: string;
	columns: Array<{ label: string; width: number }>;
	rows: Array<Array<OsWorkbookCell | null>>;
	frozenRows: number;
	frozenColumns: number;
	charts: OsWorkbookChart[];
}

/**
 * Collapse both shapes of the sheet model onto one. A workbook body is
 * authoritative when present — it is the one that carries formulas, formats
 * and the other sheets; `columns`/`rows` only mirror the active sheet.
 */
function normalizeSheets(content: SheetContent): NormalizedSheet[] {
	if (content.workbook && content.workbook.sheets.length > 0) {
		return content.workbook.sheets.map((sheet, index) => ({
			name: sheetName(sheet.name, `Sheet${index + 1}`),
			columns: sheet.columns.map((column) => ({
				label: column.label,
				width: column.width ?? 120,
			})),
			rows: sheet.rows,
			frozenRows: sheet.frozenRows ?? 0,
			frozenColumns: sheet.frozenColumns ?? 0,
			charts: sheet.charts ?? [],
		}));
	}
	return [
		{
			name: "Sheet1",
			columns: content.columns.map((label) => ({ label, width: 120 })),
			// The flat model has no formula concept: every value is a literal,
			// so a leading `=` stays text rather than becoming a formula the
			// author never wrote.
			rows: content.rows.map((row) =>
				row.map((value) => ({ input: "", value })),
			),
			frozenRows: 0,
			frozenColumns: 0,
			charts: [],
		},
	];
}

function worksheetXml(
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
	if (sheet.columns.length > 0) {
		const header = sheet.columns
			.map((column, index) =>
				literalCellXml(`${columnName(index)}1`, ' s="1"', column.label),
			)
			.join("");
		rowsXml.push(`<row r="1">${header}</row>`);
	}
	const firstDataRow = sheet.columns.length > 0 ? 2 : 1;
	for (const [rowIndex, row] of sheet.rows.entries()) {
		const reference = firstDataRow + rowIndex;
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

	// `frozenRows` counts data rows, and the header occupies row 1, so the
	// split is one row lower than the model's count.
	const ySplit = sheet.frozenRows + (sheet.columns.length > 0 ? 1 : 0);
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
		(hasDrawing ? '<drawing r:id="rId1"/>' : "") +
		"</worksheet>"
	);
}

interface ChartRange {
	firstRow: number;
	lastRow: number;
	firstColumn: number;
	lastColumn: number;
}

interface ChartPart {
	id: number;
	chart: OsWorkbookChart;
}

function chartRange(input: string): ChartRange | null {
	const match =
		/^\$?([A-Z]{1,3})\$?([1-9]\d*)(?::\$?([A-Z]{1,3})\$?([1-9]\d*))?$/i.exec(
			input.trim(),
		);
	if (!match) return null;
	const index = (name: string) => {
		let value = 0;
		for (const char of name.toUpperCase())
			value = value * 26 + char.charCodeAt(0) - 64;
		return value - 1;
	};
	const firstColumn = index(match[1]!),
		lastColumn = index(match[3] ?? match[1]!),
		firstRow = Number(match[2]) - 1,
		lastRow = Number(match[4] ?? match[2]) - 1;
	if (
		firstColumn < 0 ||
		lastColumn >= 702 ||
		firstRow < 0 ||
		lastRow >= 50_000 ||
		(lastRow - firstRow + 1) * (lastColumn - firstColumn + 1) > 200_000
	)
		return null;
	return {
		firstRow: Math.min(firstRow, lastRow),
		lastRow: Math.max(firstRow, lastRow),
		firstColumn: Math.min(firstColumn, lastColumn),
		lastColumn: Math.max(firstColumn, lastColumn),
	};
}

function chartValue(
	sheet: NormalizedSheet,
	row: number,
	column: number,
): OsSheetCell {
	return sheet.rows[row]?.[column]?.value ?? null;
}

function chartText(value: OsSheetCell, fallback: string): string {
	return value === null || value === "" ? fallback : String(value);
}

function chartFormula(sheetName_: string, range: string): string {
	return `'${sheetName_.replaceAll("'", "''")}'!${range}`;
}

function cacheXml(kind: "str" | "num", values: Array<string | number>): string {
	const tag = kind === "str" ? "strCache" : "numCache";
	const value = (item: string | number) =>
		kind === "str"
			? xmlEscape(String(item))
			: Number.isFinite(Number(item))
				? String(item)
				: "0";
	return `<c:${tag}><c:ptCount val="${values.length}"/>${values
		.map(
			(item, index) => `<c:pt idx="${index}"><c:v>${value(item)}</c:v></c:pt>`,
		)
		.join("")}</c:${tag}>`;
}

function richTitle(value: string): string {
	if (!value) return "";
	return (
		"<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p>" +
		`<a:r><a:rPr lang="en-US" sz="1400"/><a:t>${xmlEscape(value)}</a:t></a:r>` +
		'<a:endParaRPr lang="en-US"/></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>'
	);
}

function axisTitle(value: string): string {
	if (!value) return "";
	return (
		"<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p>" +
		`<a:r><a:rPr lang="en-US"/><a:t>${xmlEscape(value)}</a:t></a:r>` +
		'<a:endParaRPr lang="en-US"/></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>'
	);
}

const CHART_COLORS = ["2563EB", "16A34A", "F97316", "DC2626", "7C3AED"];

function chartSeriesXml(
	sheet: NormalizedSheet,
	chart: OsWorkbookChart,
	range: ChartRange,
	column: number,
	order: number,
): string {
	const firstDataRow = Math.min(
		range.firstRow + (chart.firstRowHeaders ? 1 : 0),
		range.lastRow,
	);
	const lastDataRow = range.lastRow;
	const pointCount = lastDataRow - firstDataRow + 1;
	const titleCell = chart.firstRowHeaders
		? `<c:tx><c:strRef><c:f>${xmlEscape(
				chartFormula(
					sheet.name,
					`$${columnName(column)}$${range.firstRow + 2}`,
				),
			)}</c:f>${cacheXml("str", [
				chartText(
					chartValue(sheet, range.firstRow, column),
					`Series ${order + 1}`,
				),
			])}</c:strRef></c:tx>`
		: `<c:tx><c:v>${xmlEscape(sheet.columns[column]?.label ?? `Series ${order + 1}`)}</c:v></c:tx>`;
	const categories = Array.from({ length: pointCount }, (_, index) => {
		const row = firstDataRow + index;
		return chart.firstColLabels
			? chartText(chartValue(sheet, row, range.firstColumn), String(row + 1))
			: String(index + 1);
	});
	const categoryXml = chart.firstColLabels
		? `<c:cat><c:strRef><c:f>${xmlEscape(
				chartFormula(
					sheet.name,
					`$${columnName(range.firstColumn)}$${firstDataRow + 2}:$${columnName(range.firstColumn)}$${lastDataRow + 2}`,
				),
			)}</c:f>${cacheXml("str", categories)}</c:strRef></c:cat>`
		: `<c:cat>${cacheXml("str", categories)
				.replace(/^<c:strCache>/, "<c:strLit>")
				.replace(/<\/c:strCache>$/, "</c:strLit>")}</c:cat>`;
	const values = Array.from({ length: pointCount }, (_, index) => {
		const value = chartValue(sheet, firstDataRow + index, column);
		return typeof value === "number" && Number.isFinite(value) ? value : 0;
	});
	const formula = chartFormula(
		sheet.name,
		`$${columnName(column)}$${firstDataRow + 2}:$${columnName(column)}$${lastDataRow + 2}`,
	);
	const dataPoints =
		chart.type === "pie"
			? values
					.map(
						(_value, index) =>
							`<c:dPt><c:idx val="${index}"/><c:spPr><a:solidFill><a:srgbClr val="${CHART_COLORS[index % CHART_COLORS.length]}"/></a:solidFill></c:spPr></c:dPt>`,
					)
					.join("")
			: "";
	return (
		`<c:ser><c:idx val="${order}"/><c:order val="${order}"/>${titleCell}` +
		`${dataPoints}${categoryXml}<c:val><c:numRef><c:f>${xmlEscape(formula)}</c:f>${cacheXml("num", values)}</c:numRef></c:val></c:ser>`
	);
}

function chartAxes(chart: OsWorkbookChart): string {
	if (chart.type === "pie") return "";
	const categoryAxis = 5_000_000 + chart.id.length * 2;
	const valueAxis = categoryAxis + 1;
	return (
		`<c:catAx><c:axId val="${categoryAxis}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/>${axisTitle(chart.xAxisTitle)}<c:tickLblPos val="nextTo"/><c:crossAx val="${valueAxis}"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/></c:catAx>` +
		`<c:valAx><c:axId val="${valueAxis}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/>${axisTitle(chart.yAxisTitle)}<c:numFmt formatCode="General" sourceLinked="1"/><c:tickLblPos val="nextTo"/><c:crossAx val="${categoryAxis}"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`
	);
}

function chartXml(sheet: NormalizedSheet, chart: OsWorkbookChart): string {
	const range = chartRange(chart.range);
	if (!range) throw new Error(`Chart ${chart.id} has an invalid source range`);
	const useLabels =
		chart.firstColLabels && range.firstColumn < range.lastColumn;
	const preparedChart = { ...chart, firstColLabels: useLabels };
	const firstValueColumn = range.firstColumn + (useLabels ? 1 : 0);
	const columns = Array.from(
		{ length: Math.max(0, range.lastColumn - firstValueColumn + 1) },
		(_, index) => firstValueColumn + index,
	);
	const seriesColumns = chart.type === "pie" ? columns.slice(0, 1) : columns;
	const series = seriesColumns
		.map((column, index) =>
			chartSeriesXml(sheet, preparedChart, range, column, index),
		)
		.join("");
	const title = richTitle(chart.title);
	const type =
		chart.type === "pie"
			? `<c:pieChart><c:varyColors val="1"/>${series}<c:firstSliceAng val="0"/></c:pieChart>`
			: chart.type === "stackedBar"
				? `<c:barChart><c:barDir val="bar"/><c:grouping val="stacked"/><c:varyColors val="0"/>${series}<c:gapWidth val="150"/><c:overlap val="100"/><c:axId val="${5_000_000 + chart.id.length * 2}"/><c:axId val="${5_000_001 + chart.id.length * 2}"/></c:barChart>`
				: chart.type === "area"
					? `<c:areaChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}<c:axId val="${5_000_000 + chart.id.length * 2}"/><c:axId val="${5_000_001 + chart.id.length * 2}"/></c:areaChart>`
					: `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}<c:marker val="0"/><c:smooth val="${chart.smooth ? 1 : 0}"/><c:axId val="${5_000_000 + chart.id.length * 2}"/><c:axId val="${5_000_001 + chart.id.length * 2}"/></c:lineChart>`;
	const legend = chart.legend
		? '<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>'
		: "";
	return (
		`<c:chartSpace xmlns:c="${CHART_NS}" xmlns:a="${DRAWING_MAIN_NS}">` +
		'<c:lang val="en-US"/><c:chart>' +
		`${title}<c:autoTitleDeleted val="${chart.title ? 0 : 1}"/>` +
		`<c:plotArea><c:layout/>${type}${chartAxes(chart)}</c:plotArea>` +
		`${legend}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/>` +
		"</c:chart><c:printSettings><c:headerFooter/><c:pageMargins b=" +
		'"0.75" l="0.7" r="0.7" t="0.75" header="0.3" footer="0.3"/>' +
		"<c:pageSetup/></c:printSettings></c:chartSpace>"
	);
}

function pixelMarker(
	pixels: number,
	sizes: number[],
	defaultSize: number,
): { index: number; offset: number } {
	let index = 0,
		offset = Math.max(0, pixels);
	while (index < 16_383) {
		const size = sizes[index] ?? defaultSize;
		if (offset < size) break;
		offset -= size;
		index += 1;
	}
	return { index, offset: Math.round(offset * 9_525) };
}

function drawingXml(sheet: NormalizedSheet, parts: ChartPart[]): string {
	const markers = (x: number, y: number) => {
		const column = pixelMarker(
			Math.max(0, x - 40),
			sheet.columns.map((item) => item.width),
			120,
		);
		const row = pixelMarker(Math.max(0, y - 22), [], 24);
		return (
			`<xdr:col>${column.index}</xdr:col><xdr:colOff>${column.offset}</xdr:colOff>` +
			`<xdr:row>${row.index}</xdr:row><xdr:rowOff>${row.offset}</xdr:rowOff>`
		);
	};
	return (
		`<xdr:wsDr xmlns:xdr="${DRAWING_NS}" xmlns:a="${DRAWING_MAIN_NS}" xmlns:r="${REL_NS}">` +
		parts
			.map(({ chart }, index) => {
				const from = markers(chart.x, chart.y);
				const to = markers(chart.x + chart.width, chart.y + chart.height);
				return (
					`<xdr:twoCellAnchor><xdr:from>${from}</xdr:from><xdr:to>${to}</xdr:to>` +
					`<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${index + 2}" name="Chart ${index + 1}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>` +
					'<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>' +
					`<a:graphic><a:graphicData uri="${CHART_NS}"><c:chart xmlns:c="${CHART_NS}" xmlns:r="${REL_NS}" r:id="rId${index + 1}"/></a:graphicData></a:graphic>` +
					"</xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>"
				);
			})
			.join("") +
		"</xdr:wsDr>"
	);
}

/** Build the `.xlsx` bytes for a sheet output's current revision. */
export async function buildXlsx(content: SheetContent): Promise<Uint8Array> {
	const sheets = normalizeSheets(content);
	const styles = new StyleTable(content.workbook ?? {});
	const headerRows = new Map(
		sheets.map((sheet) => [
			sheet.name.toLowerCase(),
			sheet.columns.length > 0 ? 1 : 0,
		]),
	);
	let drawingIndex = 0;
	let chartIndex = 0;
	const drawings = sheets.map((sheet, sheetIndex) => {
		if (!sheet.charts.length) return null;
		const index = ++drawingIndex;
		const parts = sheet.charts.map((chart) => ({
			id: ++chartIndex,
			chart,
		}));
		return { index, parts, sheetIndex };
	});
	const worksheets = sheets.map((sheet, index) =>
		worksheetXml(sheet, styles, headerRows, drawings[index] !== null),
	);

	const sheetOverrides = sheets
		.map(
			(_sheet, index) =>
				`<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
		)
		.join("");
	const drawingOverrides = drawings
		.filter((drawing): drawing is NonNullable<typeof drawing> => !!drawing)
		.map(
			(drawing) =>
				`<Override PartName="/xl/drawings/drawing${drawing.index}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`,
		)
		.join("");
	const chartOverrides = Array.from(
		{ length: chartIndex },
		(_, index) =>
			`<Override PartName="/xl/charts/chart${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`,
	).join("");

	const workbookRels = relationships([
		...sheets.map((_sheet, index) => ({
			id: `rId${index + 1}`,
			type: `${REL_NS}/worksheet`,
			target: `worksheets/sheet${index + 1}.xml`,
		})),
		{
			id: `rId${sheets.length + 1}`,
			type: `${REL_NS}/styles`,
			target: "styles.xml",
		},
	]);

	const workbook =
		`<workbook xmlns="${MAIN_NS}" xmlns:r="${REL_NS}">` +
		"<workbookPr/><bookViews><workbookView/></bookViews>" +
		`<sheets>${sheets
			.map(
				(sheet, index) =>
					`<sheet name="${xmlEscape(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`,
			)
			.join("")}</sheets>` +
		"</workbook>";
	const worksheetDrawingRels = drawings.flatMap((drawing) =>
		drawing
			? [
					xmlPart(
						`xl/worksheets/_rels/sheet${drawing.sheetIndex + 1}.xml.rels`,
						relationships([
							{
								id: "rId1",
								type: `${REL_NS}/drawing`,
								target: `../drawings/drawing${drawing.index}.xml`,
							},
						]),
					),
				]
			: [],
	);
	const drawingEntries = drawings.flatMap((drawing) => {
		if (!drawing) return [];
		const parts = drawing.parts;
		return [
			xmlPart(
				`xl/drawings/drawing${drawing.index}.xml`,
				drawingXml(sheets[drawing.sheetIndex]!, parts),
			),
			xmlPart(
				`xl/drawings/_rels/drawing${drawing.index}.xml.rels`,
				relationships(
					parts.map((part, index) => ({
						id: `rId${index + 1}`,
						type: `${REL_NS}/chart`,
						target: `../charts/chart${part.id}.xml`,
					})),
				),
			),
			...parts.map((part) =>
				xmlPart(
					`xl/charts/chart${part.id}.xml`,
					chartXml(sheets[drawing.sheetIndex]!, part.chart),
				),
			),
		];
	});

	return createZip([
		xmlPart(
			"[Content_Types].xml",
			'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
				'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
				'<Default Extension="xml" ContentType="application/xml"/>' +
				'<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
				sheetOverrides +
				drawingOverrides +
				chartOverrides +
				'<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
				"</Types>",
		),
		xmlPart(
			"_rels/.rels",
			relationships([
				{
					id: "rId1",
					type: `${REL_NS}/officeDocument`,
					target: "xl/workbook.xml",
				},
			]),
		),
		xmlPart("xl/workbook.xml", workbook),
		xmlPart("xl/_rels/workbook.xml.rels", workbookRels),
		xmlPart("xl/styles.xml", styles.render()),
		...worksheets.map((xml, index) =>
			xmlPart(`xl/worksheets/sheet${index + 1}.xml`, xml),
		),
		...worksheetDrawingRels,
		...drawingEntries,
	]);
}
