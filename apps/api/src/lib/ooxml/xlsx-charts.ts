import type {
	OsSheetCell,
	OsWorkbookChart,
	OsWorkbookPicture,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { REL_NS } from "./xlsx-namespaces";
import { columnName, type NormalizedSheet } from "./xlsx-sheet-model";
import { xmlEscape } from "./zip";

const DRAWING_NS =
	"http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing";
const DRAWING_MAIN_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
export const CHART_NS =
	"http://schemas.openxmlformats.org/drawingml/2006/chart";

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
	const rowOffset = sheet.headers.length > 0 ? 2 : 1;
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
					`$${columnName(column)}$${range.firstRow + rowOffset}`,
				),
			)}</c:f>${cacheXml("str", [
				chartText(
					chartValue(sheet, range.firstRow, column),
					`Series ${order + 1}`,
				),
			])}</c:strRef></c:tx>`
		: `<c:tx><c:v>${xmlEscape(chart.seriesNames?.[order] ?? sheet.columns[column]?.label ?? `Series ${order + 1}`)}</c:v></c:tx>`;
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
					`$${columnName(range.firstColumn)}$${firstDataRow + rowOffset}:$${columnName(range.firstColumn)}$${lastDataRow + rowOffset}`,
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
		`$${columnName(column)}$${firstDataRow + rowOffset}:$${columnName(column)}$${lastDataRow + rowOffset}`,
	);
	// Readers without a workbook theme can render the default series white.
	const fill = (index: number) =>
		`<a:solidFill><a:srgbClr val="${CHART_COLORS[index % CHART_COLORS.length]}"/></a:solidFill>`;
	const seriesStyle =
		chart.type === "pie"
			? values
					.map(
						(_value, index) =>
							`<c:dPt><c:idx val="${index}"/><c:spPr>${fill(index)}</c:spPr></c:dPt>`,
					)
					.join("")
			: chart.type === "line"
				? `<c:spPr><a:ln>${fill(order)}</a:ln></c:spPr>`
				: `<c:spPr>${fill(order)}</c:spPr>`;
	return (
		`<c:ser><c:idx val="${order}"/><c:order val="${order}"/>${titleCell}` +
		`${seriesStyle}${categoryXml}<c:val><c:numRef><c:f>${xmlEscape(formula)}</c:f>${cacheXml("num", values)}</c:numRef></c:val></c:ser>`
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

export function chartXml(
	sheet: NormalizedSheet,
	chart: OsWorkbookChart,
	embeddedWorkbookRelId?: string,
): string {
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
	const labels = chart.showValues
		? '<c:dLbls><c:showVal val="1"/></c:dLbls>'
		: "";
	const axes = `<c:axId val="${5_000_000 + chart.id.length * 2}"/><c:axId val="${5_000_001 + chart.id.length * 2}"/>`;
	const type =
		chart.type === "pie"
			? `<c:pieChart><c:varyColors val="1"/>${series}${labels}<c:firstSliceAng val="0"/></c:pieChart>`
			: chart.type === "stackedBar" || chart.type === "column"
				? `<c:barChart><c:barDir val="${chart.type === "column" ? "col" : "bar"}"/><c:grouping val="${chart.type === "column" ? "clustered" : "stacked"}"/><c:varyColors val="0"/>${series}${labels}<c:gapWidth val="150"/><c:overlap val="${chart.type === "column" ? 0 : 100}"/>${axes}</c:barChart>`
				: chart.type === "area"
					? `<c:areaChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}${labels}${axes}</c:areaChart>`
					: `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}${labels}<c:marker val="0"/><c:smooth val="${chart.smooth ? 1 : 0}"/>${axes}</c:lineChart>`;
	const legend = chart.legend
		? '<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>'
		: "";
	return (
		`<c:chartSpace xmlns:c="${CHART_NS}" xmlns:a="${DRAWING_MAIN_NS}" xmlns:r="${REL_NS}">` +
		'<c:lang val="en-US"/><c:chart>' +
		`${title}<c:autoTitleDeleted val="${chart.title ? 0 : 1}"/>` +
		`<c:plotArea><c:layout/>${type}${chartAxes(chart)}</c:plotArea>` +
		`${legend}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/>` +
		"</c:chart>" +
		(embeddedWorkbookRelId
			? `<c:externalData r:id="${xmlEscape(embeddedWorkbookRelId)}"><c:autoUpdate val="0"/></c:externalData>`
			: '<c:printSettings><c:headerFooter/><c:pageMargins b="0.75" l="0.7" r="0.7" t="0.75" header="0.3" footer="0.3"/><c:pageSetup/></c:printSettings>') +
		"</c:chartSpace>"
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

function pictureAnchor(
	picture: OsWorkbookPicture,
	id: number,
	headerRows: number,
) {
	const { column, row, columnOffset, rowOffset, width, height, alt } = picture;
	const emu = (px: number) => Math.round(px * 9_525);
	const extent = `cx="${emu(width)}" cy="${emu(height)}"`;
	return (
		`<xdr:oneCellAnchor><xdr:from><xdr:col>${column}</xdr:col><xdr:colOff>${emu(columnOffset)}</xdr:colOff><xdr:row>${row + headerRows}</xdr:row><xdr:rowOff>${emu(rowOffset)}</xdr:rowOff></xdr:from><xdr:ext ${extent}/>` +
		`<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${id + 1}" name="Picture ${id}"${alt ? ` descr="${xmlEscape(alt)}"` : ""}/><xdr:cNvPicPr/></xdr:nvPicPr>` +
		`<xdr:blipFill><a:blip r:embed="rId${id}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>` +
		`<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext ${extent}/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor>`
	);
}

export function drawingXml(sheet: NormalizedSheet, parts: ChartPart[]): string {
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
		(sheet.pictures ?? [])
			.map((picture, index) =>
				pictureAnchor(
					picture,
					parts.length + index + 1,
					sheet.headers.length ? 1 : 0,
				),
			)
			.join("") +
		"</xdr:wsDr>"
	);
}
