import type { OsWorkbookCellFormat } from "../schemas/os-output-workbook";
import type {
	OFFICE_READ_LIMITS,
	OfficeCell,
	OfficeChart,
	OfficeChartType,
	OfficeFileContent,
	OfficeSheet,
} from "./office-file-read";
import {
	attr,
	childElements,
	descendants,
	firstChild,
	firstDescendant,
	localName,
	parseXml,
	relationshipId,
	relationships,
	relsPath,
	scanXml,
	type XmlElement,
	xmlText,
} from "./office-xml";
import type { ZipReader } from "./office-zip";

const BUILT_IN_DATE_FORMATS = new Set([
	14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
	45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
]);

function isDateFormat(code: string) {
	const stripped = code
		.replace(/"[^"]*"/g, "")
		.replace(/\[[^\]]*\]/g, "")
		.replace(/\\./g, "");
	return /[dmyhs]/i.test(stripped) && !/^general$/i.test(stripped.trim());
}

const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
	$: "USD",
	"€": "EUR",
	"£": "GBP",
	"¥": "JPY",
	"₹": "INR",
	"₩": "KRW",
};

function currencyFormat(
	id: number,
	code: string | undefined,
): OsWorkbookCellFormat | undefined {
	if (code === undefined) {
		if (![5, 6, 7, 8, 42, 44].includes(id)) return undefined;
		return {
			numberFormat: "currency",
			currency: "USD",
			decimals: [5, 6, 42].includes(id) ? 0 : 2,
		};
	}
	const positive = code.split(";", 1)[0]!;
	// A locale-only tag such as [$-409] is not a currency symbol.
	const tagged = /\[\$([^-;\]]+)(?:-[^\]]+)?\]/.exec(positive)?.[1];
	const withoutTags = positive.replace(/\[[^\]]*\]/g, "");
	const symbol = tagged ?? /[$€£¥₹₩]/.exec(withoutTags)?.[0];
	if (!symbol) return undefined;
	const currency =
		CURRENCY_SYMBOLS[symbol] ??
		(/^[A-Z]{3}$/.test(symbol) ? symbol : undefined);
	const precision = /\.([0#?]+)/.exec(withoutTags)?.[1]?.length ?? 0;
	return currency
		? { numberFormat: "currency", currency, decimals: Math.min(precision, 15) }
		: undefined;
}

async function workbookStyles(zip: ZipReader) {
	const xml = await zip.text("xl/styles.xml");
	const dates = new Set<number>();
	const formats = new Map<number, OsWorkbookCellFormat>();
	if (!xml) return { dates, formats };
	const root = parseXml(xml);
	const custom = new Map<number, string>();
	for (const format of descendants(root, "numFmt"))
		custom.set(
			Number(attr(format, "numFmtId")),
			attr(format, "formatCode") ?? "",
		);
	const cellXfs = [...descendants(root, "cellXfs")][0];
	if (!cellXfs) return { dates, formats };
	childElements(cellXfs, "xf").forEach((xf, index) => {
		const id = Number(attr(xf, "numFmtId") ?? 0);
		const code = custom.get(id);
		const format = currencyFormat(id, code);
		if (format) formats.set(index, format);
		else if (
			code === undefined ? BUILT_IN_DATE_FORMATS.has(id) : isDateFormat(code)
		)
			dates.add(index);
	});
	return { dates, formats };
}

function serialDate(serial: number, date1904: boolean) {
	const days = date1904 ? serial + 1462 : serial;
	// Day 60 is the leap day 1900 never had; later serials count it.
	const epoch = Date.UTC(1899, 11, days < 60 ? 31 : 30);
	const ms = Math.round(days * 86_400) * 1000;
	const iso = new Date(epoch + ms).toISOString();
	return serial % 1 === 0
		? iso.slice(0, 10)
		: iso.slice(0, 19).replace("T", " ");
}

function columnIndex(reference: string) {
	let index = 0;
	for (const char of reference) {
		const code = char.charCodeAt(0);
		if (code < 65 || code > 90) break;
		index = index * 26 + (code - 64);
	}
	return index - 1;
}

async function sharedStrings(zip: ZipReader, part: string | undefined) {
	const xml = await zip.text(part ?? "xl/sharedStrings.xml");
	const strings: string[] = [];
	if (!xml) return strings;
	let current: string | null = null;
	let inText = false;
	let phonetic = 0;
	scanXml(xml, {
		open(name) {
			const local = localName(name);
			if (local === "si") current = "";
			else if (local === "rPh") phonetic += 1;
			else if (local === "t" && phonetic === 0) inText = true;
		},
		close(name) {
			const local = localName(name);
			if (local === "si") {
				strings.push(current ?? "");
				current = null;
			} else if (local === "rPh") phonetic -= 1;
			else if (local === "t") inText = false;
		},
		text(text) {
			if (inText && current !== null) current += text;
		},
	});
	return strings;
}

interface ChartCellRange {
	firstRow: number;
	lastRow: number;
	firstColumn: number;
	lastColumn: number;
}

function chartCellRange(
	formula: string | undefined,
	sheetName: string,
): ChartCellRange | null {
	if (!formula) return null;
	const bang = formula.lastIndexOf("!");
	if (bang >= 0) {
		const sourceName = formula
			.slice(0, bang)
			.replace(/^'(.*)'$/, "$1")
			.replaceAll("''", "'");
		if (sourceName.toLowerCase() !== sheetName.toLowerCase()) return null;
		formula = formula.slice(bang + 1);
	}
	const match =
		/^\$?([A-Z]{1,3})\$?([1-9]\d*)(?::\$?([A-Z]{1,3})\$?([1-9]\d*))?$/i.exec(
			formula.trim(),
		);
	if (!match) return null;
	const firstColumn = columnIndex(match[1]!.toUpperCase());
	const lastColumn = columnIndex((match[3] ?? match[1]!).toUpperCase());
	const firstRow = Number(match[2]),
		lastRow = Number(match[4] ?? match[2]);
	return {
		firstRow: Math.min(firstRow, lastRow),
		lastRow: Math.max(firstRow, lastRow),
		firstColumn: Math.min(firstColumn, lastColumn),
		lastColumn: Math.max(firstColumn, lastColumn),
	};
}

function officeColumnName(index: number): string {
	let label = "";
	for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26))
		label = String.fromCharCode(65 + ((n - 1) % 26)) + label;
	return label;
}

function chartMarkers(anchor: XmlElement, end: "from" | "to") {
	const marker = firstChild(anchor, end);
	if (!marker) return null;
	const number = (name: string) => {
		const value = Number(xmlText(firstChild(marker, name)));
		return Number.isFinite(value) ? value : 0;
	};
	return {
		column: number("col"),
		columnOffset: number("colOff") / 9_525,
		row: number("row"),
		rowOffset: number("rowOff") / 9_525,
	};
}

function nativeChart(
	xml: string,
	sheetName: string,
	anchor: XmlElement,
): OfficeChart | null {
	const root = parseXml(xml);
	const chart =
		firstDescendant(root, "lineChart") ??
		firstDescendant(root, "areaChart") ??
		firstDescendant(root, "pieChart") ??
		firstDescendant(root, "barChart");
	if (!chart) return null;
	const typeName = localName(chart.name);
	const grouping = firstChild(chart, "grouping");
	const barDirection = firstChild(chart, "barDir");
	const type: OfficeChartType | null =
		typeName === "lineChart"
			? "line"
			: typeName === "areaChart"
				? "area"
				: typeName === "pieChart"
					? "pie"
					: typeName === "barChart" &&
						  attr(
								barDirection ?? { name: "", attrs: {}, children: [] },
								"val",
						  ) === "bar" &&
						  attr(grouping ?? { name: "", attrs: {}, children: [] }, "val") ===
								"stacked"
						? "stackedBar"
						: null;
	if (!type) return null;
	const series = [...descendants(chart, "ser")];
	const parsed = series.map((item) => {
		const value = firstDescendant(item, "val"),
			title = firstDescendant(item, "tx"),
			category = firstDescendant(item, "cat");
		return {
			valueRange: chartCellRange(
				value ? xmlText(firstDescendant(value, "f")) : undefined,
				sheetName,
			),
			titleRange: chartCellRange(
				title ? xmlText(firstDescendant(title, "f")) : undefined,
				sheetName,
			),
			categoryRange: chartCellRange(
				category ? xmlText(firstDescendant(category, "f")) : undefined,
				sheetName,
			),
		};
	});
	const values = parsed.map((item) => item.valueRange);
	if (
		!values.length ||
		values.some(
			(range) =>
				!range ||
				range.firstColumn !== range.lastColumn ||
				range.firstRow !== values[0]!.firstRow ||
				range.lastRow !== values[0]!.lastRow,
		)
	)
		return null;
	const firstValues = values[0]!;
	if (
		values.some(
			(range, index) => range!.firstColumn !== values[0]!.firstColumn + index,
		)
	)
		return null;
	const titleRanges = parsed.map((item) => item.titleRange);
	const firstRowHeaders =
		titleRanges.every(
			(range, index) =>
				range &&
				range.firstRow === firstValues.firstRow - 1 &&
				range.lastRow === range.firstRow &&
				range.firstColumn === values[index]!.firstColumn &&
				range.lastColumn === range.firstColumn,
		) && firstValues.firstRow > 2;
	const categories = parsed[0]!.categoryRange;
	const firstColLabels =
		!!categories &&
		categories.firstColumn + 1 === firstValues.firstColumn &&
		categories.firstRow === firstValues.firstRow &&
		categories.lastRow === firstValues.lastRow;
	const firstColumn = firstColLabels
		? categories!.firstColumn
		: firstValues.firstColumn;
	const startRow = firstValues.firstRow - (firstRowHeaders ? 3 : 2);
	const endRow = firstValues.lastRow - 2;
	if (startRow < 0 || endRow < startRow) return null;
	const range =
		`${officeColumnName(firstColumn)}${startRow + 1}:` +
		`${officeColumnName(values.at(-1)!.lastColumn)}${endRow + 1}`;
	const titleElement =
		firstDescendant(root, "chart") &&
		firstChild(firstDescendant(root, "chart")!, "title");
	const title = titleElement
		? [...descendants(titleElement, "t")].map(xmlText).join("")
		: "";
	const categoryAxis = firstDescendant(root, "catAx");
	const valueAxis = firstDescendant(root, "valAx");
	const axisText = (axis: XmlElement | undefined) => {
		const axisTitle = axis && firstChild(axis, "title");
		return axisTitle
			? [...descendants(axisTitle, "t")].map(xmlText).join("")
			: "";
	};
	const from = chartMarkers(anchor, "from"),
		to = chartMarkers(anchor, "to");
	if (!from || !to) return null;
	const x = 40 + from.column * 120 + from.columnOffset;
	const y = 22 + from.row * 24 + from.rowOffset;
	const width = Math.max(
		240,
		Math.min(
			1_600,
			(to.column - from.column) * 120 + to.columnOffset - from.columnOffset,
		),
	);
	const height = Math.max(
		160,
		Math.min(1_200, (to.row - from.row) * 24 + to.rowOffset - from.rowOffset),
	);
	return {
		type,
		range,
		title,
		xAxisTitle: axisText(categoryAxis),
		yAxisTitle: axisText(valueAxis),
		legend: !!firstDescendant(root, "legend"),
		firstRowHeaders,
		firstColLabels,
		smooth:
			attr(
				firstDescendant(chart, "smooth") ?? {
					name: "",
					attrs: {},
					children: [],
				},
				"val",
			) === "1",
		x: Math.max(0, Math.round(x)),
		y: Math.max(0, Math.round(y)),
		width: Math.round(width),
		height: Math.round(height),
	};
}

async function readSheetCharts(
	zip: ZipReader,
	sheetPart: string,
	sheetXml: string,
	sheetName: string,
	losses?: { charts: number; mergedRanges: number; pictures: number },
): Promise<OfficeChart[]> {
	const sheetRoot = parseXml(sheetXml);
	if (losses)
		losses.mergedRanges += [...descendants(sheetRoot, "mergeCell")].length;
	const sheetRels = relationships(
		await zip.text(relsPath(sheetPart)),
		sheetPart.slice(0, sheetPart.lastIndexOf("/") + 1),
	);
	const charts: OfficeChart[] = [];
	for (const drawing of descendants(sheetRoot, "drawing")) {
		const drawingPart = sheetRels.get(relationshipId(drawing) ?? "")?.target;
		if (!drawingPart) continue;
		const drawingXml = await zip.text(drawingPart);
		if (!drawingXml) continue;
		const drawingRoot = parseXml(drawingXml);
		if (losses) {
			losses.charts += [...descendants(drawingRoot, "chart")].length;
			losses.pictures += [...descendants(drawingRoot, "pic")].length;
		}
		const drawingRels = relationships(
			await zip.text(relsPath(drawingPart)),
			drawingPart.slice(0, drawingPart.lastIndexOf("/") + 1),
		);
		for (const anchor of descendants(drawingRoot, "twoCellAnchor")) {
			const chartRef = firstDescendant(anchor, "chart");
			const chartPart = chartRef
				? drawingRels.get(relationshipId(chartRef) ?? "")?.target
				: undefined;
			const chartXml = chartPart ? await zip.text(chartPart) : null;
			if (!chartXml) continue;
			const chart = nativeChart(chartXml, sheetName, anchor);
			if (chart) charts.push(chart);
			if (charts.length >= 100) return charts;
		}
	}
	return charts;
}

export async function readXlsx(
	zip: ZipReader,
	limits: Pick<typeof OFFICE_READ_LIMITS, "rows" | "columns" | "sheets">,
	forEditableCopy = false,
): Promise<OfficeFileContent> {
	const workbookXml = await zip.text("xl/workbook.xml");
	if (!workbookXml) throw new Error("This file is not a readable spreadsheet.");
	const workbook = parseXml(workbookXml);
	const rels = relationships(
		await zip.text("xl/_rels/workbook.xml.rels"),
		"xl/",
	);
	const sharedPart = [...rels.values()].find((rel) =>
		rel.type.endsWith("/sharedStrings"),
	)?.target;
	const strings = await sharedStrings(zip, sharedPart);
	const styles = await workbookStyles(zip);
	const date1904 = [...descendants(workbook, "workbookPr")].some((element) =>
		["1", "true"].includes(attr(element, "date1904") ?? ""),
	);
	const sheets: OfficeSheet[] = [];
	const losses = forEditableCopy
		? { charts: 0, mergedRanges: 0, dates: 0, pictures: 0 }
		: undefined;
	let truncated = false;
	const declared = [...descendants(workbook, "sheet")];
	for (const sheet of declared) {
		if (sheets.length >= limits.sheets) {
			truncated = true;
			break;
		}
		const target = rels.get(relationshipId(sheet) ?? "")?.target;
		const xml = target ? await zip.text(target) : null;
		if (xml === null) continue;
		const { truncated: sheetTruncated, ...read } = readWorksheet(
			xml,
			strings,
			styles,
			date1904,
			limits,
			losses,
		);
		const name = attr(sheet, "name") || `Sheet${sheets.length + 1}`;
		const charts = await readSheetCharts(zip, target!, xml, name, losses);
		if (losses) losses.charts -= charts.length;
		truncated ||= sheetTruncated;
		sheets.push({ name, ...read, charts });
	}
	if (sheets.length === 0)
		sheets.push({ name: "Sheet1", rows: [], formulas: [] });
	return {
		kind: "sheet",
		format: "xlsx",
		truncated,
		sheets,
		...(losses ? { copyLosses: losses } : {}),
	};
}

function readWorksheet(
	xml: string,
	strings: string[],
	styles: Awaited<ReturnType<typeof workbookStyles>>,
	date1904: boolean,
	limits: Pick<typeof OFFICE_READ_LIMITS, "rows" | "columns">,
	losses?: { dates: number },
) {
	const rows: OfficeCell[][] = [];
	const formulas: OfficeSheet["formulas"] = [];
	const cellFormats: NonNullable<OfficeSheet["cellFormats"]> = [];
	let frozenRows = 0;
	let frozenColumns = 0;
	let inSheetView = false;
	let truncated = false;
	let rowIndex = -1;
	let columnCursor = 0;
	let cell: {
		column: number;
		type: string;
		style: number;
		value: string;
		inline: string;
		formula: string;
	} | null = null;
	let capture: "v" | "t" | "f" | null = null;
	let inSheetData = false;
	let stopped = false;
	scanXml(xml, {
		open(name, attrs) {
			if (stopped) return;
			const local = localName(name);
			if (local === "sheetView") inSheetView = attrs.workbookViewId === "0";
			if (
				inSheetView &&
				local === "pane" &&
				(attrs.state === "frozen" || attrs.state === "frozenSplit")
			) {
				frozenRows = frozenCount(attrs.ySplit, limits.rows);
				frozenColumns = frozenCount(attrs.xSplit, limits.columns);
			}
			if (local === "sheetData") inSheetData = true;
			if (!inSheetData) return;
			if (local === "row") {
				const declared = Number(attrs.r);
				rowIndex =
					Number.isInteger(declared) && declared > 0
						? declared - 1
						: rowIndex + 1;
				columnCursor = 0;
				if (rowIndex >= limits.rows) {
					truncated = true;
					stopped = true;
				}
			} else if (local === "c") {
				const column = attrs.r ? columnIndex(attrs.r) : columnCursor;
				columnCursor = column + 1;
				cell = {
					column,
					type: attrs.t ?? "n",
					style: Number(attrs.s ?? 0),
					value: "",
					inline: "",
					formula: "",
				};
			} else if (cell && (local === "v" || local === "f")) capture = local;
			else if (cell && local === "t") capture = "t";
		},
		close(name) {
			if (stopped) return;
			const local = localName(name);
			if (local === "sheetView") inSheetView = false;
			if (local === "sheetData") inSheetData = false;
			if (local === "v" || local === "f" || local === "t") capture = null;
			if (local !== "c" || !cell) return;
			const current = cell;
			cell = null;
			if (current.column < 0 || rowIndex < 0) return;
			if (current.column >= limits.columns) {
				truncated = true;
				return;
			}
			const value = cellValue(current, strings, styles.dates, date1904);
			if (value === null && !current.formula) return;
			const format = styles.formats.get(current.style);
			if (
				losses &&
				!current.formula &&
				typeof value === "string" &&
				styles.dates.has(current.style) &&
				current.type === "n" &&
				format?.numberFormat !== "date"
			)
				losses.dates++;
			const row = (rows[rowIndex] ??= []);
			while (row.length < current.column) row.push(null);
			row[current.column] = value;
			if (current.formula)
				formulas.push({
					row: rowIndex,
					column: current.column,
					formula: current.formula,
				});
			if (format)
				cellFormats.push({ row: rowIndex, column: current.column, format });
		},
		text(text) {
			if (!cell || !capture) return;
			if (capture === "v") cell.value += text;
			else if (capture === "f") cell.formula += text;
			else cell.inline += text;
		},
	});
	const dense: OfficeCell[][] = [];
	for (let index = 0; index < rows.length; index += 1)
		dense.push(rows[index] ?? []);
	// A formula without a cached value still occupies its row and column.
	return {
		rows: dense,
		formulas,
		cellFormats,
		frozenRows,
		frozenColumns,
		truncated,
	};
}

function frozenCount(value: string | undefined, limit: number): number {
	const count = Number(value);
	return Number.isInteger(count) && count > 0 ? Math.min(count, limit) : 0;
}

function cellValue(
	cell: { type: string; style: number; value: string; inline: string },
	strings: string[],
	dates: Set<number>,
	date1904: boolean,
): OfficeCell {
	switch (cell.type) {
		case "s":
			return strings[Number(cell.value)] ?? null;
		case "inlineStr":
			return cell.inline || null;
		case "str":
		case "e":
			return cell.value || null;
		case "b":
			return cell.value === "1";
		default: {
			if (cell.value === "") return null;
			const number = Number(cell.value);
			if (!Number.isFinite(number)) return cell.value;
			return dates.has(cell.style) ? serialDate(number, date1904) : number;
		}
	}
}
