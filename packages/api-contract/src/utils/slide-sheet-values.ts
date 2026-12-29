import {
	OS_SLIDE_CHART_MAX_CATEGORIES,
	OS_SLIDE_CHART_MAX_SERIES,
	OS_SLIDE_TABLE_MAX_CELL_CHARS,
	OS_SLIDE_TABLE_MAX_COLUMNS,
	OS_SLIDE_TABLE_MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import type {
	OsPresentationElement,
	OsSlideSheetSource,
	OsSlideSheetValues,
} from "../schemas/os-output-presentation";
import type {
	OsWorkbook,
	OsWorkbookSheet,
} from "../schemas/os-output-workbook";
import { parseWorkbookRange } from "@tedix/api-contract/utils/os-workbook-pivot";
import { chartData } from "@tedix/api-contract/utils/os-workbook-charts";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";

/** Only materialize the data a native Slides chart or table can show. */
export function slideSheetValues(
	workbook: OsWorkbook,
	sheet: OsWorkbookSheet,
	source: OsSlideSheetSource,
): OsSlideSheetValues | null {
	if (source.kind === "chart") {
		const chart = sheet.charts?.find(({ id }) => id === source.chartId);
		if (!chart) return null;
		const data = chartData(sheet, chart);
		if (!data) return null;
		const series = chart.type === "pie" ? data.series.slice(0, 1) : data.series;
		if (
			data.categories.length > OS_SLIDE_CHART_MAX_CATEGORIES ||
			series.length > OS_SLIDE_CHART_MAX_SERIES
		)
			return null;
		const { type, title, xAxisTitle, yAxisTitle, legend, smooth, showValues } =
			chart;
		return {
			kind: "chart",
			chart: {
				type,
				title,
				xAxisTitle,
				yAxisTitle,
				legend,
				smooth,
				showValues,
				categories: data.categories.map((category) =>
					category.slice(0, 200).toWellFormed(),
				),
				series: series.map(({ name, values }) => ({
					name: name.slice(0, 200).toWellFormed(),
					values,
				})),
			},
		};
	}
	const range = parseWorkbookRange(source.range);
	if (!range) return null;
	const height = range.rowEnd - range.rowStart + 1;
	const width = range.columnEnd - range.columnStart + 1;
	if (height > OS_SLIDE_TABLE_MAX_ROWS || width > OS_SLIDE_TABLE_MAX_COLUMNS)
		return null;
	const rows = Array.from({ length: height }, (_, row) =>
		Array.from({ length: width }, (_, column) =>
			formatWorkbookNumber(
				sheet.rows[range.rowStart + row]?.[range.columnStart + column] ?? null,
				workbook,
				Boolean(sheet.pivot),
			),
		),
	);
	return rows.some((row) =>
		row.some((cell) => cell.length > OS_SLIDE_TABLE_MAX_CELL_CHARS),
	)
		? null
		: { kind: "table", rows };
}

export function withSlideSheetValues(
	element: OsPresentationElement,
	values: OsSlideSheetValues,
): OsPresentationElement {
	if (element.type !== values.kind) return element;
	const { kind: _kind, ...props } = values;
	return { ...element, props: { ...element.props, ...props } };
}

/** A link is valid for one deck. A copy in another file keeps its visible values. */
export function dropSlideSheetLink(element: OsPresentationElement): void {
	if (!element.props?.sheetSource) return;
	delete element.props.sheetSource;
	delete element.props.sheetLinkProof;
}
