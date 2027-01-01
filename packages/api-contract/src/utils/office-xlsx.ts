import { workbookBorderSides, workbookBorderStyles } from "./workbook-borders";
import {
	OsWorkbookPictureSchema,
	WorkbookFontNameSchema,
	type OsWorkbookCellFormat,
	type OsWorkbookPicture,
} from "../schemas/os-output-workbook";
import { officePictureReader } from "./office-pictures";
import { OS_OUTPUT_MAX_IMAGES } from "./os-output-assets";
import {
	choicesFitExcel,
	editChoiceLists,
} from "@tedix/api-contract/utils/sheet-choice-lists";
import type {
	OFFICE_READ_LIMITS,
	OfficeCell,
	OfficeChart,
	OfficeFileContent,
	OfficeSheet,
} from "./office-file-read";
import { chartAttribute, chartSeriesName, officeChart } from "./office-charts";
import { OS_SHEET_CELL_MAX_LENGTH } from "./os-output-limits";
import { offsetFormula, parseWorkbookRange } from "./os-workbook-pivot";
import { plainFunctionNames } from "./excel-function-names";
import { CURRENCY_SYMBOLS } from "./typed-amount";
import { validWorkbookLink } from "./workbook-links";
import { filterToken, hiddenFilterRows } from "./workbook-filter";
import { unsupportedDateTextFormat } from "./workbook-date-text-functions";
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
import {
	differentialLooks,
	officeColorRule,
	type OfficeColorRule,
} from "./office-xlsx-color-rules";
import { xlsxColor, type XlsxColor } from "./office-xlsx-colors";
import { OS_OUTPUT_COMMENT_THREADS_MAX } from "../schemas/os-output-comments";
import { readExcelComments, readExcelPeople } from "./office-xlsx-comments";
import type { ZipReader } from "./office-zip";

const BUILT_IN_DATE_FORMATS = new Set([
	14, 15, 16, 17, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56,
	57, 58,
]);
const BUILT_IN_TIME_FORMATS = new Set([18, 19, 20, 21, 32, 33, 45, 47]);

function dateNumberFormat(id: number, code: string | undefined) {
	if (code === undefined) {
		if (id === 22) return "datetime";
		if (id === 46) return "duration";
		if (BUILT_IN_DATE_FORMATS.has(id)) return "date";
		if (BUILT_IN_TIME_FORMATS.has(id)) return "time";
		return undefined;
	}
	const format = code.replace(/"[^"]*"|[\\_*]./g, "").split(";", 1)[0]!;
	if (/\[hh?\]/i.test(format)) return "duration";
	const tokens = format
		.replace(/\[([hms]+)\]/gi, "$1")
		.replace(/\[[^\]]*\]/g, "");
	const time = /[hs]|AM\/PM|A\/P/i.test(tokens);
	if (time) return /[dy]/i.test(tokens) ? "datetime" : "time";
	if (/[dmy]/i.test(tokens)) return "date";
	return undefined;
}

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

function percentFormat(
	id: number,
	code?: string,
): OsWorkbookCellFormat | undefined {
	if (code === undefined) {
		if (id === 9 || id === 10)
			return { numberFormat: "percent", decimals: id === 9 ? 0 : 2 };
		return undefined;
	}
	// Only a real percent operator scales the value. Ignore quoted and escaped literals.
	const positive = code
		.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, "")
		.split(";", 1)[0]!
		.trim();
	const match = /^0(?:\.(0+))?\s*%$/.exec(positive);
	if (match)
		return {
			numberFormat: "percent",
			decimals: Math.min(15, match[1]?.length ?? 0),
		};
}

/** Thousands separators and decimals, such as #,##0.00; brackets become a minus. */
function plainNumberFormat(
	id: number,
	code: string | undefined,
): OsWorkbookCellFormat | undefined {
	if (code === undefined) {
		if (id === 1 || id === 2) return { decimals: id === 1 ? 0 : 2 };
		// Grouped amounts, whole or with cents; 41 and 43 are the comma styles.
		if ([3, 37, 38, 41].includes(id))
			return { numberFormat: "number", decimals: 0 };
		if ([4, 39, 40, 43].includes(id))
			return { numberFormat: "number", decimals: 2 };
		return id === 11 ? { numberFormat: "scientific", decimals: 2 } : undefined;
	}
	const positive = code.split(";", 1)[0]!.replace(/[_*]./g, "").trim();
	const match = /^(#,##)?0(?:\.(0+))?(E\+00)?$/i.exec(positive);
	if (!match || (match[1] && match[3])) return undefined;
	return {
		...(match[1] || match[3]
			? { numberFormat: match[1] ? "number" : "scientific" }
			: {}),
		decimals: Math.min(15, match[2]?.length ?? 0),
	};
}

function fontSize(font: XmlElement | undefined) {
	const size = font && firstChild(font, "sz");
	return size && Number(attr(size, "val"));
}

function fontStyle(
	font: XmlElement,
	normalSize: number,
	normalColor: XmlElement | undefined,
	color: XlsxColor,
) {
	const style: OsWorkbookCellFormat = {};
	const size = fontSize(font);
	if (
		size !== undefined &&
		size > 0 &&
		Number.isFinite(size) &&
		size !== normalSize
	)
		style.fontSize = Math.min(96, Math.max(6, Math.round((size * 4) / 3)));
	const fontColor = firstChild(font, "color");
	// Excel's normal foreground (untinted Dark 1) follows the screen theme in Tedix.
	const defaultForeground =
		fontColor &&
		attr(fontColor, "theme") === "1" &&
		Number(attr(fontColor, "tint") ?? 0) === 0 &&
		(!normalColor ||
			(attr(normalColor, "theme") === "1" &&
				Number(attr(normalColor, "tint") ?? 0) === 0));
	const textColor = !defaultForeground && color(fontColor);
	if (textColor) style.textColor = textColor;
	for (const [tag, key] of [
		["b", "bold"],
		["i", "italic"],
		["u", "underline"],
		["strike", "strike"],
	] as const) {
		const flag = firstChild(font, tag);
		if (flag && !/^(?:0|false|off|none)$/i.test(attr(flag, "val") ?? ""))
			style[key] = true;
	}
	return style;
}

async function workbookStyles(zip: ZipReader, themePart: string | undefined) {
	const xml = await zip.text("xl/styles.xml");
	const formats = new Map<number, OsWorkbookCellFormat>();
	/** What a cell style has that Tedix does not copy, for the notice. */
	const omitted = new Map<
		number,
		{ font: boolean; border: boolean; number: boolean }
	>();
	const unsupportedRuleStyles = new Set<number>();
	if (!xml) return { formats, looks: [], omitted, unsupportedRuleStyles };
	const root = parseXml(xml);
	const themeXml = await zip.text(themePart ?? "xl/theme/theme1.xml");
	const theme = themeXml ? parseXml(themeXml) : undefined;
	const color = xlsxColor(root, theme);
	const looks = differentialLooks(root, color);
	const differential = firstDescendant(root, "dxfs");
	if (differential)
		childElements(differential, "dxf").forEach((style, index) => {
			const font = firstChild(style, "font");
			if (
				firstChild(style, "border") ||
				(font &&
					(firstChild(font, "name") ||
						firstChild(font, "rFont") ||
						firstChild(font, "scheme")))
			)
				unsupportedRuleStyles.add(index);
		});
	const custom = new Map<number, string>();
	for (const format of descendants(root, "numFmt"))
		custom.set(
			Number(attr(format, "numFmtId")),
			attr(format, "formatCode") ?? "",
		);
	const fontList = firstDescendant(root, "fonts");
	const fonts = fontList ? childElements(fontList, "font") : [];
	const normal = [...descendants(root, "cellStyle")].find(
		(style) => attr(style, "builtinId") === "0",
	);
	const styleXfList = firstDescendant(root, "cellStyleXfs");
	const styleXfs = styleXfList ? childElements(styleXfList, "xf") : [];
	const normalXf = styleXfs[Number((normal && attr(normal, "xfId")) ?? 0)];
	const normalFont = fonts[Number((normalXf && attr(normalXf, "fontId")) ?? 0)];
	const normalSize = fontSize(normalFont) || 11;
	const normalColor = normalFont && firstChild(normalFont, "color");
	const styles = fonts.map((font) => {
		const style = fontStyle(font, normalSize, normalColor, color);
		const scheme = attr(firstChild(font, "scheme") ?? font, "val");
		const slot =
			theme && (scheme === "major" || scheme === "minor")
				? firstDescendant(theme, scheme + "Font")
				: undefined;
		const latin = slot && firstChild(slot, "latin");
		const name = firstChild(font, "name");
		const family =
			(latin && attr(latin, "typeface")) || (name && attr(name, "val"));
		const parsed = WorkbookFontNameSchema.safeParse(family);
		if (parsed.success) style.fontFamily = parsed.data;
		return { style, lost: Boolean(family) && !parsed.success };
	});
	const fillList = firstDescendant(root, "fills");
	const fills =
		fillList &&
		childElements(fillList, "fill").map((fill) => {
			const pattern = firstChild(fill, "patternFill");
			if (pattern && attr(pattern, "patternType") === "solid")
				return color(firstChild(pattern, "fgColor"));
		});
	const cellXfs = firstDescendant(root, "cellXfs");
	if (!cellXfs) return { formats, looks, omitted, unsupportedRuleStyles };
	const borderList = firstDescendant(root, "borders");
	const borders = (borderList ? childElements(borderList, "border") : []).map(
		(border) => {
			const edges: NonNullable<OsWorkbookCellFormat["borders"]> = {};
			let lost = false;
			for (const side of childElements(border)) {
				const styleName = attr(side, "style");
				if (!styleName || styleName === "none") continue;
				const name = localName(side.name);
				const edge = workbookBorderSides.find((value) => value === name);
				const style = workbookBorderStyles.find((value) => value === styleName);
				if (!edge || !style) {
					lost = true;
					continue;
				}
				const ink = color(firstChild(side, "color"));
				edges[edge] = ink ? { style, color: ink } : { style };
			}
			return { edges, lost };
		},
	);
	childElements(cellXfs, "xf").forEach((xf, index) => {
		const base = styleXfs[Number(attr(xf, "xfId") ?? 0)];
		const styleId = (
			id: "fontId" | "fillId" | "borderId",
			apply: "applyFont" | "applyFill" | "applyBorder",
		) =>
			Number(
				(/^(0|false)$/i.test(attr(xf, apply) ?? "")
					? undefined
					: attr(xf, id)) ??
					(base && attr(base, id)) ??
					0,
			);
		const id = Number(attr(xf, "numFmtId") ?? 0);
		const code = custom.get(id);
		const numberFormat = dateNumberFormat(id, code);
		const shown =
			percentFormat(id, code) ??
			currencyFormat(id, code) ??
			(numberFormat ? { numberFormat } : plainNumberFormat(id, code));
		const fontId = styleId("fontId", "applyFont");
		const format: OsWorkbookCellFormat = { ...styles[fontId]?.style, ...shown };
		const border = borders[styleId("borderId", "applyBorder")];
		if (border && Object.keys(border.edges).length)
			format.borders = border.edges;
		omitted.set(index, {
			font: styles[fontId]?.lost ?? false,
			border: border?.lost ?? false,
			// 49 and @ are text, which needs no number format.
			number:
				!shown &&
				(code === undefined
					? id !== 0 && id !== 49
					: !/^(?:general|@)?$/i.test(code)),
		});
		const fill = fills?.[styleId("fillId", "applyFill")];
		if (fill) format.fillColor = fill;
		const alignment = firstChild(xf, "alignment");
		if (alignment && !/^(0|false)$/i.test(attr(xf, "applyAlignment") ?? "")) {
			const horizontal = attr(alignment, "horizontal");
			if (
				horizontal === "left" ||
				horizontal === "right" ||
				horizontal === "center"
			)
				format.horizontalAlign = horizontal;
			if (/^(1|true)$/i.test(attr(alignment, "wrapText") ?? ""))
				format.wrap = true;
		}
		if (Object.keys(format).length) formats.set(index, format);
	});
	return { formats, looks, omitted, unsupportedRuleStyles };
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

// The copy preview can inspect literal formats and formats in local cells
// without running workbook formulas.
const TEXT_FORMAT_ARGUMENT =
	/^\s*TEXT\s*\(\s*(?:\$?[a-z]+\$?[1-9]\d*|[+-]?\d+(?:\.\d+)?)\s*,\s*(?:"((?:[^"]|"")*)"|\$?([a-z]+)\$?([1-9]\d*))\s*\)\s*$/i;

function countUnsupportedTextFormats(sheet: OfficeSheet): number {
	let count = 0;
	for (const { formula } of sheet.formulas) {
		const match = TEXT_FORMAT_ARGUMENT.exec(formula);
		if (!match) continue;
		const [, literal, column, row] = match;
		const pattern =
			literal !== undefined
				? literal.replaceAll('""', '"')
				: sheet.rows[Number(row) - 1]?.[columnIndex(column!.toUpperCase())];
		if (typeof pattern === "string" && unsupportedDateTextFormat(pattern))
			count += 1;
	}
	return count;
}

async function sharedStrings(zip: ZipReader, part: string | undefined) {
	const xml = await zip.text(part ?? "xl/sharedStrings.xml");
	const strings: string[] = [];
	const styledStrings = new Set<number>();
	if (!xml) return { strings, styledStrings };
	let current: string | null = null;
	let inText = false;
	let phonetic = 0;
	scanXml(xml, {
		open(name) {
			const local = localName(name);
			if (local === "si") current = "";
			else if (local === "rPh") phonetic += 1;
			else if (local === "rPr" && current !== null && phonetic === 0)
				styledStrings.add(strings.length);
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
	return { strings, styledStrings };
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
	rows: OfficeCell[][],
	limits: Pick<typeof OFFICE_READ_LIMITS, "rows" | "columns">,
): OfficeChart | string {
	const chart = officeChart(xml);
	if (chart.warning) return chart.warning;
	const rangeWarning = `${chart.label} was left out: its data and labels must use one rectangular range on this sheet.`;
	const parsed = chart.series.map((item) => {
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
			hasCategory: !!category,
			name: chartSeriesName(item),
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
		return rangeWarning;
	const firstValues = values[0]!;
	if (
		values.some(
			(range, index) => range!.firstColumn !== values[0]!.firstColumn + index,
		)
	)
		return rangeWarning;
	const titleRanges = parsed.map((item) => item.titleRange);
	const firstRowHeaders =
		titleRanges.every(
			(range, index) =>
				range &&
				range.firstRow === firstValues.firstRow - 1 &&
				range.lastRow === range.firstRow &&
				range.firstColumn === values[index]!.firstColumn &&
				range.lastColumn === range.firstColumn,
		) && firstValues.firstRow > 1;
	const categories = parsed[0]!.categoryRange;
	const firstColLabels =
		!!categories &&
		categories.firstColumn + 1 === firstValues.firstColumn &&
		categories.lastColumn === categories.firstColumn &&
		categories.firstRow === firstValues.firstRow &&
		categories.lastRow === firstValues.lastRow &&
		parsed.every(
			({ categoryRange }) =>
				categoryRange?.firstColumn === categories.firstColumn &&
				categoryRange.lastColumn === categories.lastColumn &&
				categoryRange.firstRow === categories.firstRow &&
				categoryRange.lastRow === categories.lastRow,
		);
	if (!firstColLabels && parsed.some((item) => item.hasCategory)) {
		// Our exported charts without category references use numbered literals.
		const numbered = chart.series.every((item) => {
			const cat = firstChild(item, "cat");
			const literal = cat && firstChild(cat, "strLit");
			return (
				!!literal &&
				childElements(literal, "pt").every(
					(point, index) =>
						xmlText(firstChild(point, "v")) === String(index + 1),
				)
			);
		});
		if (!numbered) return rangeWarning;
	}
	const firstColumn = firstColLabels
		? categories!.firstColumn
		: firstValues.firstColumn;
	const startRow = firstValues.firstRow - (firstRowHeaders ? 1 : 0);
	const endRow = firstValues.lastRow;
	const lastColumn = values.at(-1)!.lastColumn;
	if (
		endRow > limits.rows ||
		lastColumn >= limits.columns ||
		(endRow - startRow + 1) * (lastColumn - firstColumn + 1) > 200_000
	)
		return `${chart.label} was left out: its source range exceeds the copy limit.`;
	const range =
		`${officeColumnName(firstColumn)}${startRow}:` +
		`${officeColumnName(lastColumn)}${endRow}`;
	const seriesNames = parsed.map(({ titleRange, name }) => {
		const cell =
			titleRange && rows[titleRange.firstRow - 1]?.[titleRange.firstColumn];
		return firstRowHeaders
			? null
			: (cell == null ? name : String(cell).slice(0, 200)) || null;
	});
	const from = chartMarkers(anchor, "from"),
		to = chartMarkers(anchor, "to");
	const pos = firstChild(anchor, "pos");
	const extent = firstChild(anchor, "ext");
	const emu = (node: XmlElement | undefined, key: string, fallback: number) => {
		const value = Number(chartAttribute(node, key));
		return Number.isFinite(value) ? value / 9525 : fallback;
	};
	const x = from
		? 40 + from.column * 120 + from.columnOffset
		: emu(pos, "x", 40);
	const y = from ? 22 + from.row * 24 + from.rowOffset : emu(pos, "y", 22);
	const width =
		from && to
			? (to.column - from.column) * 120 + to.columnOffset - from.columnOffset
			: emu(extent, "cx", 520);
	const height =
		from && to
			? (to.row - from.row) * 24 + to.rowOffset - from.rowOffset
			: emu(extent, "cy", 320);
	const bounded = (value: number, min: number, max: number) =>
		Math.round(Math.max(min, Math.min(max, value)));
	return {
		...chart.options,
		range,
		firstRowHeaders,
		firstColLabels,
		...(seriesNames.some(Boolean) ? { seriesNames } : {}),
		x: bounded(x, 0, 2_000_000),
		y: bounded(y, 0, 2_000_000),
		width: bounded(width, 240, 1_600),
		height: bounded(height, 160, 1_200),
	};
}

async function readSheetPicture(
	anchor: XmlElement,
	shape: XmlElement,
	sheet: Omit<OfficeSheet, "name">,
	reader: ReturnType<typeof officePictureReader>,
	rels: ReturnType<typeof relationships>,
	limits: Pick<typeof OFFICE_READ_LIMITS, "rows" | "columns">,
): Promise<OsWorkbookPicture | undefined> {
	const from = chartMarkers(anchor, "from");
	if (
		!from ||
		from.row < 0 ||
		from.row >= limits.rows ||
		from.column < 0 ||
		from.column >= limits.columns
	)
		return;
	const to = chartMarkers(anchor, "to");
	const transform = firstDescendant(shape, "xfrm");
	const crop = firstDescendant(shape, "srcRect");
	// Keep the original raster only when it represents what Excel displayed.
	if (
		(crop && ["l", "t", "r", "b"].some((edge) => Number(attr(crop, edge)))) ||
		(transform &&
			(Number(attr(transform, "rot")) ||
				["flipH", "flipV"].some((axis) =>
					["1", "true"].includes(attr(transform, axis) ?? ""),
				)))
	)
		return;
	const extent =
		firstChild(anchor, "ext") ?? (transform && firstChild(transform, "ext"));
	let width = Number(extent && attr(extent, "cx")) / 9_525;
	let height = Number(extent && attr(extent, "cy")) / 9_525;
	if (to) {
		if (
			to.row < from.row ||
			to.row > limits.rows ||
			to.column < from.column ||
			to.column > limits.columns
		)
			return;
		width = to.columnOffset - from.columnOffset;
		height = to.rowOffset - from.rowOffset;
		for (let column = from.column; column < to.column; column++)
			if (!sheet.hiddenColumns?.includes(column))
				width += sheet.columnWidths?.[column] ?? sheet.defaultColumnWidth ?? 64;
		const hidden = new Set(sheet.hiddenRows);
		for (let row = from.row; row < to.row; row++)
			if (!hidden.has(row)) height += sheet.rowHeights?.[row] ?? 20;
	}
	const picture = await reader.read(
		shape,
		rels,
		firstDescendant(shape, "cNvPr"),
	);
	if (!picture) return;
	const result = OsWorkbookPictureSchema.safeParse({
		...picture,
		...from,
		width: Number.isFinite(width) ? width : picture.width,
		height: Number.isFinite(height) ? height : picture.height,
	});
	return result.success ? result.data : undefined;
}

async function readSheetDrawings(
	zip: ZipReader,
	sheetPart: string,
	sheetXml: string,
	sheetName: string,
	sheet: Omit<OfficeSheet, "name">,
	limits: Pick<typeof OFFICE_READ_LIMITS, "rows" | "columns">,
	pictureReader: ReturnType<typeof officePictureReader> | undefined,
	warnings: Set<string>,
	losses?: {
		charts: number;
		mergedRanges: number;
		pictures: number;
	},
) {
	const pictures: OsWorkbookPicture[] = [];
	const sheetRoot = parseXml(sheetXml);
	if (losses) {
		losses.mergedRanges += [...descendants(sheetRoot, "mergeCell")].length;
		losses.pictures += [...descendants(sheetRoot, "picture")].length;
	}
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
		const drawingRoot = firstChild(parseXml(drawingXml), "wsDr");
		if (!drawingRoot) continue;
		if (losses) {
			losses.charts += [...descendants(drawingRoot, "chart")].length;
			losses.pictures += [...descendants(drawingRoot, "pic")].length;
		}
		const drawingRels = relationships(
			await zip.text(relsPath(drawingPart)),
			drawingPart.slice(0, drawingPart.lastIndexOf("/") + 1),
		);
		for (const anchor of childElements(drawingRoot)) {
			const shape = firstChild(anchor, "pic");
			if (shape && pictureReader && pictures.length < OS_OUTPUT_MAX_IMAGES) {
				const picture = await readSheetPicture(
					anchor,
					shape,
					sheet,
					pictureReader,
					drawingRels,
					limits,
				);
				if (picture) pictures.push(picture);
			}
			const chartRef = firstDescendant(anchor, "chart");
			if (!chartRef) continue;
			if (charts.length >= 100) {
				warnings.add(
					`${sheetName}: only the first 100 supported charts can be copied.`,
				);
				continue;
			}
			const rel = drawingRels.get(relationshipId(chartRef) ?? "");
			const chartXml = rel?.type.endsWith("/chart")
				? await zip.text(rel.target)
				: null;
			const chart = rel?.type.endsWith("/chartEx")
				? "A chart was left out: extended Office charts aren’t supported."
				: chartXml
					? nativeChart(chartXml, sheetName, anchor, sheet.rows, limits)
					: "A chart was left out: its chart data is missing or linked outside the file.";
			if (typeof chart === "string") {
				if (warnings.size < 20) warnings.add(`${sheetName}: ${chart}`);
			} else charts.push(chart);
		}
	}
	return { charts, ...(pictures.length ? { pictures } : {}) };
}

const FORMULA_NUMBER = /(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/i;
const DEFINED_NAME_NUMBER = new RegExp(`^[+-]?${FORMULA_NUMBER.source}$`, "i");
const SHEET_LABEL = /'(?:[^']|'')+'|[\p{L}\p{N}_.]+/u;
const NAME_IDENTIFIER = /[\p{L}_\\][\p{L}\p{N}\p{M}_.\\]*/u;
const NAME_END = String.raw`(?![\p{L}\p{N}\p{M}_.\\$])`;
// Consume literals, bracketed references and sheet qualifiers before looking
// for names. A qualifier can also select a name defined on another sheet.
const DEFINED_NAME_TOKEN = new RegExp(
	[
		String.raw`"(?:[^"]|"")*(?:"|$)|\[[^\]]*\]|#[A-Z][A-Z0-9/_.]*[!?]?`,
		String.raw`(?<sheet>${SHEET_LABEL.source})(?<sheetEnd>:(?:${SHEET_LABEL.source}))?!(?:(?<scoped>${NAME_IDENTIFIER.source})${NAME_END})?`,
		String.raw`(?:\$[A-Z]{1,3}\$?|[A-Z]{1,3}\$)[1-9]\d*${NAME_END}`,
		String.raw`\$?[A-Z]{1,3}:\$?[A-Z]{1,3}${NAME_END}`,
		String.raw`(?<name>${NAME_IDENTIFIER.source})|${FORMULA_NUMBER.source}|'(?:[^']|'')+'`,
	].join("|"),
	"giu",
);

function unquoteSheet(name: string) {
	return name.startsWith("'") ? name.slice(1, -1).replaceAll("''", "'") : name;
}

function formulaNumber(value: number): string {
	// The sheet calculator accepts decimal literals but not exponent notation.
	const [coefficient, exponent] = String(Math.abs(value)).split("e");
	let decimal = coefficient!;
	if (exponent !== undefined) {
		const digits = decimal.replace(".", "");
		const point = Number(exponent) + 1;
		decimal =
			point <= 0
				? `0.${"0".repeat(-point)}${digits}`
				: point >= digits.length
					? digits.padEnd(point, "0")
					: `${digits.slice(0, point)}.${digits.slice(point)}`;
	}
	return value < 0 ? `(-${decimal})` : decimal;
}

function definedNameReplacement(
	source: string,
	sheetNames: ReadonlyMap<string, { name: string; index: number }>,
	owner: string | undefined,
): string | null {
	if (DEFINED_NAME_NUMBER.test(source)) {
		const value = Number(source);
		return Number.isFinite(value) ? formulaNumber(value) : null;
	}
	if (/^(TRUE|FALSE)$/i.test(source)) return source.toUpperCase();
	if (/^"(?:[^"]|"")*"$/.test(source)) return source;
	const separator = source.lastIndexOf("!");
	const qualifier = separator < 0 ? owner : source.slice(0, separator);
	const sheet =
		qualifier === undefined
			? undefined
			: sheetNames.get(unquoteSheet(qualifier).toLowerCase())?.name;
	const range = source.slice(separator + 1);
	if (!sheet || !parseWorkbookRange(range)) return null;
	const label = /^[A-Za-z_][A-Za-z0-9_]*$/.test(sheet)
		? sheet
		: `'${sheet.replaceAll("'", "''")}'`;
	return `${label}!${range.toUpperCase()}`;
}

function readDefinedNames(
	workbook: XmlElement,
	sheetNames: ReadonlyMap<string, { name: string; index: number }>,
	declared: XmlElement[],
) {
	const global = new Map<string, string | null>();
	const locals = new Map<number, typeof global>();
	for (const definition of descendants(workbook, "definedName")) {
		const name = attr(definition, "name")?.toLowerCase();
		if (!name) continue;
		const localSheetId = attr(definition, "localSheetId");
		let scope = global;
		let owner: string | undefined;
		if (localSheetId !== undefined) {
			if (!/^\d+$/.test(localSheetId)) continue;
			const index = Number(localSheetId);
			const sheet = declared[index];
			if (!sheet) continue;
			owner = attr(sheet, "name");
			scope = locals.get(index) ?? new Map();
			locals.set(index, scope);
		}
		const target = xmlText(definition).trim().replace(/^=\s*/, "");
		scope.set(
			name,
			name.startsWith("_xlnm.")
				? null
				: definedNameReplacement(target, sheetNames, owner),
		);
	}
	if (!global.size && !locals.size) return undefined;

	return (sheetIndex: number, formula: string): string | null => {
		let result = "";
		let start = 0;
		for (const match of formula.matchAll(DEFINED_NAME_TOKEN)) {
			const { name, sheet, sheetEnd, scoped } = match.groups!;
			const identifier = scoped ?? name;
			const end = match.index + match[0].length;
			if (!identifier || /^\s*[(\[]/.test(formula.slice(end))) continue;
			// An external book or a 3-D reference doesn't select a local name.
			if (sheetEnd || (sheet && formula[match.index - 1] === "]")) continue;
			const index = sheet
				? sheetNames.get(unquoteSheet(sheet).toLowerCase())?.index
				: sheetIndex;
			if (index === undefined) continue;
			const key = identifier.toLowerCase();
			const local = locals.get(index)?.get(key);
			const replacement =
				local !== undefined ? local : sheet ? undefined : global.get(key);
			if (replacement === undefined) continue;
			if (replacement === null) return null;
			result += formula.slice(start, match.index) + replacement;
			start = end;
			if (result.length >= OS_SHEET_CELL_MAX_LENGTH) return null;
		}
		if (!start) return formula;
		const rewritten = result + formula.slice(start);
		return rewritten.length < OS_SHEET_CELL_MAX_LENGTH ? rewritten : null;
	};
}

export async function readXlsx(
	zip: ZipReader,
	limits: Pick<typeof OFFICE_READ_LIMITS, "rows" | "columns" | "sheets">,
	forEditableCopy = false,
	includePictures = forEditableCopy,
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
	const stringTable = await sharedStrings(zip, sharedPart);
	const people = forEditableCopy
		? await readExcelPeople(
				zip,
				[...rels.values()].find((rel) => rel.type.endsWith("/person"))?.target,
			)
		: new Map<string, string>();
	let availableComments = OS_OUTPUT_COMMENT_THREADS_MAX;
	const styles = await workbookStyles(
		zip,
		[...rels.values()].find((rel) => rel.type.endsWith("/theme"))?.target,
	);
	const date1904 = [...descendants(workbook, "workbookPr")].some((element) =>
		["1", "true"].includes(attr(element, "date1904") ?? ""),
	);
	const sheets: OfficeSheet[] = [];
	const pictureReader = includePictures ? officePictureReader(zip) : undefined;
	const losses:
		| (NonNullable<OfficeFileContent["copyLosses"]> & {
				charts: number;
				mergedRanges: number;
				pictures: number;
				comments: number;
		  })
		| undefined = forEditableCopy
		? { charts: 0, mergedRanges: 0, pictures: 0, comments: 0 }
		: undefined;
	const chartWarnings = new Set<string>();
	const unsupportedFilters = new Set<string>();
	let unsupportedTextFormats = 0;
	let truncated = false;
	const declared = [...descendants(workbook, "sheet")];
	const sheetNames = new Map<string, { name: string; index: number }>();
	if (forEditableCopy) {
		let count = 0;
		for (const [index, sheet] of declared.entries()) {
			const target = rels.get(relationshipId(sheet) ?? "")?.target;
			if (!target || !zip.has(target)) continue;
			const name = attr(sheet, "name") || `Sheet${count + 1}`;
			sheetNames.set(name.toLowerCase(), { name: name.trim(), index });
			if (++count >= limits.sheets) break;
		}
	}
	const rewriteNames = forEditableCopy
		? readDefinedNames(workbook, sheetNames, declared)
		: undefined;
	for (const [index, sheet] of declared.entries()) {
		if (sheets.length >= limits.sheets) {
			truncated = true;
			break;
		}
		const target = rels.get(relationshipId(sheet) ?? "")?.target;
		const xml = target ? await zip.text(target) : null;
		if (xml === null) continue;
		const state = attr(sheet, "state");
		const relXml = await zip.text(relsPath(target!));
		const { truncated: sheetTruncated, ...read } = readWorksheet(
			xml,
			stringTable,
			styles,
			date1904,
			limits,
			losses,
			unsupportedFilters,
			relXml,
			rewriteNames && ((formula) => rewriteNames(index, formula)),
		);
		const name = attr(sheet, "name") || `Sheet${sheets.length + 1}`;
		const drawings = await readSheetDrawings(
			zip,
			target!,
			xml,
			name,
			read,
			limits,
			pictureReader,
			chartWarnings,
			losses,
		);
		if (losses) {
			losses.charts -= drawings.charts.length;
			losses.pictures -= drawings.pictures?.length ?? 0;
		}
		truncated ||= sheetTruncated;
		const imported: OfficeSheet = {
			name,
			...read,
			...drawings,
			...(state === "hidden" || state === "veryHidden"
				? { hidden: state }
				: {}),
		};
		if (losses) {
			const sheetRels = relationships(
				relXml,
				target!.slice(0, target!.lastIndexOf("/") + 1),
			);
			const review = await readExcelComments(
				zip,
				sheetRels.values(),
				people,
				limits,
				`sheet-${sheets.length + 1}`,
				availableComments,
			);
			availableComments -= review.comments.length;
			losses.comments += review.omitted;
			if (review.comments.length) imported.comments = review.comments;
			if (review.detailsLost) imported.commentDetailsLost = true;
			unsupportedTextFormats += countUnsupportedTextFormats(imported);
		}
		sheets.push(imported);
	}
	if (sheets.length === 0)
		sheets.push({ name: "Sheet1", rows: [], formulas: [] });
	const copyLosses = losses && {
		...losses,
		...(unsupportedTextFormats ? { textFormats: unsupportedTextFormats } : {}),
	};
	return {
		kind: "sheet",
		format: "xlsx",
		truncated,
		sheets,
		...(copyLosses ? { copyLosses } : {}),
		...(losses &&
		([...rels.values()].some((rel) => /\/richValueRel$/i.test(rel.type)) ||
			sheets.some((sheet) =>
				sheet.formulas.some(({ formula }) =>
					/(?:^|[^\w.])(?:_xlfn\.)?IMAGE\s*\(/i.test(formula),
				),
			))
			? { cellPicturesOmitted: true }
			: {}),
		...(unsupportedFilters.size
			? { unsupportedFilters: [...unsupportedFilters] }
			: {}),
		chartWarnings: [...chartWarnings],
	};
}

const FILTER_NAMES: ReadonlyMap<string, string> = new Map([
	["top10", "Top 10 filters"],
	["colorFilter", "color filters"],
	["iconFilter", "icon filters"],
	["dynamicFilter", "dynamic filters"],
	["customFilters", "custom filters"],
	["dateGroupItem", "date group filters"],
]);

function readAutoFilter(
	element: XmlElement,
	rows: OfficeCell[][],
	limits: Pick<typeof OFFICE_READ_LIMITS, "rows" | "columns">,
	warn: (type: string) => void,
): OfficeSheet["filter"] {
	const range = chartCellRange(attr(element, "ref"), "");
	if (
		!range ||
		range.firstRow > limits.rows ||
		range.firstColumn >= limits.columns
	) {
		warn("filters outside the copied range");
		return;
	}
	const row = range.firstRow - 1;
	const endRow = Math.min(range.lastRow, limits.rows) - 1;
	const firstColumn = range.firstColumn;
	const lastColumn = Math.min(range.lastColumn, limits.columns - 1);
	const columns = Array.from(
		{ length: lastColumn - firstColumn + 1 },
		(_, index) => firstColumn + index,
	);
	const criteria: NonNullable<OfficeSheet["filter"]>["criteria"] = {};
	for (const rule of childElements(element, "filterColumn")) {
		const index = Number(attr(rule, "colId") ?? NaN);
		const column = firstColumn + index;
		if (!Number.isInteger(index) || index < 0 || column > lastColumn) {
			warn("filters outside the copied range");
			continue;
		}
		const [list, ...extra] = childElements(rule);
		if (!list) continue;
		if (localName(list.name) !== "filters" || extra.length) {
			warn(FILTER_NAMES.get(localName(list.name)) ?? "unsupported filters");
			continue;
		}
		const values = new Map<string, string>();
		const blank = /^(1|true)$/.test(attr(list, "blank") ?? "");
		let unsupported = false;
		for (const item of childElements(list)) {
			const value = attr(item, "val");
			if (localName(item.name) === "filter" && value !== undefined) {
				values.set(value.toLowerCase(), value);
			} else {
				warn(FILTER_NAMES.get(localName(item.name)) ?? "unsupported filters");
				unsupported = true;
			}
		}
		if (unsupported) continue;
		if (
			values.size + Number(blank) > 500 ||
			[...values.values()].some(
				(value) => value.length > OS_SHEET_CELL_MAX_LENGTH,
			)
		) {
			warn("filters with too many or oversized values");
			continue;
		}
		// Excel stores its list as strings; use the actual cell types and spelling
		// when mapping the list onto the sheet editor's typed choices.
		const tokens = new Set<string>(blank ? ["z:"] : []);
		const unmatched = new Map(values);
		for (
			let index = row + 1;
			index <= Math.min(endRow, rows.length - 1);
			index++
		) {
			const value = rows[index]?.[column];
			if (value == null || value === "") continue;
			const key = String(value).toLowerCase();
			if (!values.has(key)) continue;
			tokens.add(filterToken({ value }));
			unmatched.delete(key);
		}
		for (const value of unmatched.values()) tokens.add(`s:${value}`);
		if (tokens.size > 500) {
			warn("filters with too many or oversized values");
			continue;
		}
		criteria[column] = tokens.size ? [...tokens] : ["x:__none__"];
	}
	return { row, endRow, columns, criteria, rowOrder: [], sort: null };
}

function pixelSize(
	value: string | undefined,
	scale: number,
	min: number,
	max: number,
) {
	const size = Number(value);
	return Number.isFinite(size) && value?.trim()
		? Math.min(max, Math.max(min, Math.round(size * scale)))
		: undefined;
}

function readWorksheet(
	xml: string,
	{ strings, styledStrings }: Awaited<ReturnType<typeof sharedStrings>>,
	styles: Awaited<ReturnType<typeof workbookStyles>>,
	date1904: boolean,
	limits: Pick<typeof OFFICE_READ_LIMITS, "rows" | "columns">,
	losses: OfficeFileContent["copyLosses"],
	unsupportedFilters: Set<string>,
	linkRelationships: string | null,
	rewriteNames?: (formula: string) => string | null,
) {
	const rows: OfficeCell[][] = [];
	const formulas: OfficeSheet["formulas"] = [];
	const sharedFormulas = new Map<string, OfficeSheet["formulas"][number]>();
	const columnSpans: NonNullable<OfficeSheet["columnSpans"]> = [];
	const cellFormats: NonNullable<OfficeSheet["cellFormats"]> = [];
	const links: NonNullable<OfficeSheet["links"]> = [];
	const linkTargets = new Map<string, string>();
	if (linkRelationships) {
		for (const rel of descendants(
			parseXml(linkRelationships),
			"Relationship",
		)) {
			const id = attr(rel, "Id");
			const target = attr(rel, "Target");
			if (
				id &&
				target &&
				attr(rel, "TargetMode") === "External" &&
				attr(rel, "Type")?.endsWith("/hyperlink")
			)
				linkTargets.set(id, target);
		}
	}
	const linkRanges: Array<{
		range: ChartCellRange;
		target: string | null;
		label?: string;
	}> = [];
	const columnWidths: Record<number, number> = {};
	const rowHeights: number[] = [];
	const hiddenRows: number[] = [];
	const hiddenColumns = new Set<number>();
	let defaultColumnWidth: number | undefined;
	let defaultRowHeight = 20; // Excel's usual 15 points at 96 DPI.
	let autoFilter: XmlElement | undefined;
	const filterStack: XmlElement[] = [];
	let choiceLists: NonNullable<OfficeSheet["choiceLists"]> = [];
	let validation:
		| { refs?: string; formula: string; capturing: boolean }
		| undefined;
	let frozenRows = 0;
	let frozenColumns = 0;
	let inSheetView = false;
	let truncated = false;
	let rowIndex = -1;
	let columnCursor = 0;
	let rowStyle: string | undefined;
	const columnStyles: Array<string | undefined> = [];
	let cell: {
		column: number;
		type: string;
		style: number;
		value: string;
		inline: string;
		formula: string;
		sharedFormulaId?: string;
		styledText?: boolean;
	} | null = null;
	let capture: "v" | "t" | "f" | null = null;
	let inSheetData = false;
	let stopped = false;
	let mergeRowCount = 0;
	const colorRules: Array<{ priority: number; rule: OfficeColorRule }> = [];
	let colored = "";
	let rule: { attrs: Record<string, string>; formulas: string[] } | null = null;
	function addColorRule(
		{ attrs, formulas }: NonNullable<typeof rule>,
		ranges: string,
	) {
		const cells = ranges.split(/\s+/).flatMap((text) => {
			const range = chartCellRange(text, "");
			return range &&
				range.firstRow <= limits.rows &&
				range.firstColumn < limits.columns
				? [range]
				: [];
		});
		const singleColumn =
			cells.length === 1 && cells[0]!.firstColumn === cells[0]!.lastColumn
				? cells[0]
				: undefined;
		// Excel writes a rule's formulas for the top left cell of all its ranges.
		const found = cells.length
			? officeColorRule(
					attrs,
					formulas,
					officeColumnName(Math.min(...cells.map((c) => c.firstColumn))) +
						Math.min(...cells.map((c) => c.firstRow)),
					styles.looks,
					singleColumn,
				)
			: undefined;
		if (!found || colorRules.length + cells.length > 100) {
			if (losses)
				losses.conditionalFormats = (losses.conditionalFormats ?? 0) + 1;
			return;
		}
		if (losses && styles.unsupportedRuleStyles.has(Number(attrs.dxfId)))
			losses.conditionalFormats = (losses.conditionalFormats ?? 0) + 1;
		for (const c of cells)
			colorRules.push({
				priority: Number(attrs.priority) || 0,
				rule: {
					range: `${officeColumnName(c.firstColumn)}${c.firstRow}:${officeColumnName(Math.min(c.lastColumn, limits.columns - 1))}${Math.min(c.lastRow, limits.rows)}`,
					...found,
				},
			});
	}
	scanXml(xml, {
		open(name, attrs) {
			const local = localName(name);
			if (local === "autoFilter" || filterStack.length) {
				const element = { name, attrs, children: [] };
				const parent = filterStack.at(-1);
				if (parent) parent.children.push(element);
				else autoFilter = element;
				filterStack.push(element);
				return;
			}
			if (losses) {
				if (local === "dataValidation")
					validation = {
						refs: attrs.type === "list" ? attrs.sqref : undefined,
						formula: "",
						capturing: false,
					};
				else if (local === "formula1" && validation)
					validation.capturing = true;
			}
			if (local === "hyperlink" && !inSheetData) {
				const range = chartCellRange(attrs.ref, "");
				const id = relationshipId({ name, attrs, children: [] });
				const address = id ? linkTargets.get(id) : undefined;
				const location = attrs.location;
				const raw = id
					? address && (location ? `${address}#${location}` : address)
					: location && `#${location}`;
				if (range)
					linkRanges.push({
						range,
						target: validWorkbookLink(raw) ?? null,
						label: attrs.display ?? raw,
					});
			}
			if (local === "sheetFormatPr") {
				defaultColumnWidth = pixelSize(attrs.defaultColWidth, 7, 36, 640);
				defaultRowHeight =
					pixelSize(attrs.defaultRowHeight, 4 / 3, 20, 600) ?? 20;
			} else if (local === "col") {
				const width = pixelSize(attrs.width, 7, 36, 640);
				const first = Number(attrs.min);
				const last = Number(attrs.max);
				if (Number.isInteger(first) && first > 0 && Number.isInteger(last)) {
					for (
						let index = first;
						index <= Math.min(last, limits.columns);
						index++
					) {
						if (width !== undefined) columnWidths[index - 1] = width;
						columnStyles[index - 1] = attrs.style;
						if (losses && attrs.style && Number(attrs.style) !== 0)
							losses.rowColumnStyles = 1;
						if (/^(1|true)$/i.test(attrs.hidden ?? ""))
							hiddenColumns.add(index - 1);
						else hiddenColumns.delete(index - 1);
					}
				}
			}
			if (local === "mergeCell" && attrs.ref?.includes(":")) {
				const range = chartCellRange(attrs.ref, "");
				if (
					range &&
					range.lastRow <= limits.rows &&
					range.lastColumn < limits.columns &&
					(range.lastRow > range.firstRow ||
						range.lastColumn > range.firstColumn)
				) {
					const rowSpan = range.lastRow - range.firstRow + 1;
					columnSpans.push({
						row: range.firstRow - 1,
						column: range.firstColumn,
						span: range.lastColumn - range.firstColumn + 1,
						...(rowSpan > 1 ? { rowSpan } : {}),
					});
					if (losses) mergeRowCount = Math.max(mergeRowCount, range.lastRow);
				}
			}
			// Newer rules, such as data bars, sit in Excel's extension list.
			if (local === "conditionalFormatting" && !inSheetData)
				colored = name === local ? (attrs.sqref ?? "") : "";
			if (local === "cfRule") rule = { attrs, formulas: [] };
			if (rule && local === "formula") rule.formulas.push("");
			if (stopped) return;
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
				rowStyle = /^(1|true)$/i.test(attrs.customFormat ?? "")
					? attrs.s
					: undefined;
				if (losses && rowStyle && Number(rowStyle) !== 0)
					losses.rowColumnStyles = 1;
				if (rowIndex >= limits.rows) {
					truncated = true;
					stopped = true;
				} else {
					const height = pixelSize(attrs.ht, 4 / 3, 20, 600);
					if (height !== undefined) rowHeights[rowIndex] = height;
					if (/^(1|true)$/i.test(attrs.hidden ?? "")) hiddenRows.push(rowIndex);
				}
			} else if (local === "c") {
				const column = attrs.r ? columnIndex(attrs.r) : columnCursor;
				columnCursor = column + 1;
				cell = {
					column,
					type: attrs.t ?? "n",
					style: Number(attrs.s ?? rowStyle ?? columnStyles[column] ?? 0),
					value: "",
					inline: "",
					formula: "",
				};
			} else if (cell && local === "rPr" && cell.type === "inlineStr") {
				cell.styledText = true;
			} else if (cell && local === "f") {
				capture = "f";
				if (attrs.t === "shared") cell.sharedFormulaId = attrs.si;
			} else if (cell && local === "v") capture = "v";
			else if (cell && local === "t") capture = "t";
		},
		close(name) {
			if (filterStack.length) {
				filterStack.pop();
				return;
			}
			const local = localName(name);
			if (local === "cfRule" && rule) {
				addColorRule(rule, colored);
				rule = null;
			}
			if (validation && local === "formula1") validation.capturing = false;
			if (validation && local === "dataValidation" && losses) {
				const source = /^"([^"]*)"$/.exec(validation.formula.trim())?.[1];
				const choices = source?.split(",") ?? [];
				const supported = choicesFitExcel(choices);
				const ranges = validation.refs
					?.trim()
					.split(/\s+/)
					.map((ref) => chartCellRange(ref, ""));
				let omitted = !supported || !ranges?.length;
				if (supported && ranges) {
					for (const range of ranges) {
						if (
							!range ||
							range.firstRow > limits.rows ||
							range.firstColumn >= limits.columns ||
							choiceLists.length >= 1000
						) {
							omitted = true;
							continue;
						}
						if (
							range.lastRow > limits.rows ||
							range.lastColumn >= limits.columns
						)
							omitted = true;
						choiceLists = editChoiceLists(choiceLists, {
							range: {
								rowStart: range.firstRow - 1,
								rowEnd: Math.min(range.lastRow, limits.rows) - 1,
								columnStart: range.firstColumn,
								columnEnd: Math.min(range.lastColumn, limits.columns - 1),
							},
							choices,
						});
					}
				}
				if (omitted) losses.validationRules = (losses.validationRules ?? 0) + 1;
				validation = undefined;
			}
			if (stopped) return;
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
			const id = current.sharedFormulaId;
			const master =
				id !== undefined && !current.formula && sharedFormulas.get(id);
			const original = master
				? offsetFormula(
						`=${master.formula}`,
						rowIndex - master.row,
						current.column - master.column,
					).slice(1)
				: plainFunctionNames(current.formula);
			const formula =
				rewriteNames && original ? rewriteNames(original) : original;
			if (id !== undefined && current.formula)
				sharedFormulas.set(id, {
					row: rowIndex,
					column: current.column,
					formula: original,
				});
			if (formula === null && losses)
				losses.namedFormulas = (losses.namedFormulas ?? 0) + 1;
			let value = cellValue(current, strings);
			if (
				losses &&
				(current.styledText ||
					(current.type === "s" && styledStrings.has(Number(current.value))))
			)
				losses.cellTextStyles = (losses.cellTextStyles ?? 0) + 1;
			const format = styles.formats.get(current.style);
			const omitted = losses && styles.omitted.get(current.style);
			if (omitted) {
				if (omitted.border) losses.cellBorders = (losses.cellBorders ?? 0) + 1;
				if (current.value || current.inline || current.formula) {
					if (omitted.number)
						losses.numberFormats = (losses.numberFormats ?? 0) + 1;
					if (omitted.font) losses.cellFonts = (losses.cellFonts ?? 0) + 1;
				}
			}
			if (value === null && !formula && !format) return;
			// Sheets use Excel's 1900 system. Clock times are fractions of a day
			// independent of the workbook epoch, so only shift calendar dates.
			if (
				date1904 &&
				typeof value === "number" &&
				(format?.numberFormat === "date" || format?.numberFormat === "datetime")
			)
				value += 1462;
			const row = (rows[rowIndex] ??= []);
			while (row.length < current.column) row.push(null);
			row[current.column] = value;
			if (formula)
				formulas.push({
					row: rowIndex,
					column: current.column,
					formula,
				});
			if (format)
				cellFormats.push({ row: rowIndex, column: current.column, format });
		},
		text(text) {
			if (rule?.formulas.length)
				rule.formulas[rule.formulas.length - 1] += text;
			if (validation?.capturing && validation.formula.length <= 257)
				validation.formula += text.slice(0, 258);
			if (!cell || !capture) return;
			if (capture === "v") cell.value += text;
			else if (capture === "f") cell.formula += text;
			else cell.inline += text;
		},
	});
	// Range links cover existing cells as well as an empty top-left anchor.
	// Bound expansion because overlapping ranges can repeat the entire grid.
	let rangeCellsLeft = 100_000;
	for (const { range, target, label } of linkRanges) {
		const lastRow = Math.min(range.lastRow, limits.rows);
		const lastColumn = Math.min(range.lastColumn, limits.columns - 1);
		if (range.firstRow > lastRow || range.firstColumn > lastColumn) continue;
		const add = (row: number, column: number) =>
			links.push({ row, column, target });
		const firstRow = range.firstRow - 1;
		const anchor = (rows[firstRow] ??= []);
		anchor[range.firstColumn] ??=
			label?.slice(0, OS_SHEET_CELL_MAX_LENGTH) ?? null;
		add(firstRow, range.firstColumn);
		const area = (lastRow - firstRow) * (lastColumn - range.firstColumn + 1);
		if (area === 1) continue;
		if (area > rangeCellsLeft) {
			truncated = true;
			continue;
		}
		rangeCellsLeft -= area;
		for (let row = firstRow; row < Math.min(lastRow, rows.length); row++) {
			const values = rows[row];
			if (!values) continue;
			for (
				let column = range.firstColumn;
				column <= Math.min(lastColumn, values.length - 1);
				column++
			) {
				if (
					values[column] != null &&
					(row !== firstRow || column !== range.firstColumn)
				)
					add(row, column);
			}
		}
	}
	const filter =
		autoFilter &&
		readAutoFilter(autoFilter, rows, limits, (type) => {
			if (!losses) return;
			losses.filters = (losses.filters ?? 0) + 1;
			unsupportedFilters.add(type);
		});
	const rowCount = Math.max(
		rows.length,
		rowHeights.length,
		mergeRowCount,
		hiddenRows.reduce((end, row) => Math.max(end, row + 1), 0),
	);
	const filtered =
		filter &&
		hiddenFilterRows(filter, rowCount, (row, column) =>
			filterToken({ value: rows[row]?.[column] }),
		);
	const manuallyHidden = hiddenRows.filter((row) => !filtered?.has(row));
	const dense: OfficeCell[][] = [];
	for (let index = 0; index < rowCount; index += 1)
		dense.push(rows[index] ?? []);
	// A formula without a cached value still occupies its row and column.
	return {
		rows: dense,
		formulas,
		...(manuallyHidden.length ? { hiddenRows: manuallyHidden } : {}),
		...(hiddenColumns.size ? { hiddenColumns: [...hiddenColumns] } : {}),
		...(columnSpans.length ? { columnSpans } : {}),
		cellFormats,
		...(links.length ? { links } : {}),
		...(Object.keys(columnWidths).length ? { columnWidths } : {}),
		...(defaultColumnWidth !== undefined ? { defaultColumnWidth } : {}),
		...(rowHeights.length
			? {
					rowHeights: Array.from(
						rowHeights,
						(height) => height ?? defaultRowHeight,
					),
				}
			: {}),
		...(filter ? { filter } : {}),
		...(colorRules.length
			? {
					colorRules: colorRules
						.sort((a, b) => a.priority - b.priority)
						.map((entry) => entry.rule),
				}
			: {}),
		...(choiceLists.length ? { choiceLists } : {}),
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
	cell: { type: string; value: string; inline: string },
	strings: string[],
): OfficeCell {
	switch (cell.type) {
		case "s":
			return cell.value === "" ? null : (strings[Number(cell.value)] ?? null);
		case "inlineStr":
			return cell.inline || null;
		case "str":
		case "e":
			return cell.value || null;
		case "b":
			return cell.value === "" ? null : cell.value === "1";
		default: {
			if (cell.value === "") return null;
			const number = Number(cell.value);
			return Number.isFinite(number) ? number : cell.value;
		}
	}
}
