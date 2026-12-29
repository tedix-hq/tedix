import type { OsChartOptions } from "../schemas/os-output-workbook";
import type { OsSlideChart } from "../schemas/os-output-presentation";
import {
	attr,
	childElements,
	descendants,
	firstChild,
	firstDescendant,
	localName,
	parseXml,
	type XmlElement,
	xmlText,
} from "./office-xml";

export function chartAttribute(node: XmlElement | undefined, name: string) {
	return node && attr(node, name);
}

function chartEnabled(node: XmlElement | undefined) {
	return !!node && !/^(0|false)$/i.test(attr(node, "val") ?? "");
}

function title(node: XmlElement | undefined, limit: number) {
	const element = node && firstChild(node, "title");
	if (!element) return "";
	return (
		[...descendants(element, "t")].map(xmlText).join("") ||
		xmlText(firstDescendant(element, "v"))
	).slice(0, limit);
}

export function officeChart(xml: string) {
	const root = parseXml(xml);
	const chart = firstDescendant(root, "chart");
	const plot = chart && firstChild(chart, "plotArea");
	const plots = plot
		? childElements(plot).filter((item) =>
				localName(item.name).endsWith("Chart"),
			)
		: [];
	const [seriesPlot] = plots;
	const name = seriesPlot && localName(seriesPlot.name);
	const direction =
		seriesPlot && chartAttribute(firstChild(seriesPlot, "barDir"), "val");
	const grouping =
		seriesPlot && chartAttribute(firstChild(seriesPlot, "grouping"), "val");
	const heading = title(chart, 200);
	const label = heading ? `Chart “${heading}”` : "A chart";
	const description =
		plots.length > 1
			? "combination"
			: name === "barChart"
				? `${grouping ?? "clustered"} ${direction === "col" ? "column" : "bar"}`
				: (name?.replace(/Chart$/, "").replace(/([a-z])([A-Z])/g, "$1 $2") ??
					"unknown");
	const type: OsChartOptions["type"] | undefined =
		name === "lineChart" && (!grouping || grouping === "standard")
			? "line"
			: name === "areaChart" && (!grouping || grouping === "standard")
				? "area"
				: name === "pieChart"
					? "pie"
					: name === "barChart" && direction === "bar" && grouping === "stacked"
						? "stackedBar"
						: name === "barChart" &&
							  direction === "col" &&
							  (!grouping ||
									grouping === "clustered" ||
									grouping === "standard")
							? "column"
							: undefined;
	if (!type || !seriesPlot || plots.length !== 1 || !chart || !plot)
		return {
			warning: `${label} was left out: ${description} charts aren’t supported.`,
		} as const;
	return {
		label,
		series: childElements(seriesPlot, "ser"),
		options: {
			type,
			title: heading,
			xAxisTitle: title(
				firstChild(plot, "catAx") ?? firstChild(plot, "dateAx"),
				100,
			),
			yAxisTitle: title(firstChild(plot, "valAx"), 100),
			legend: !!firstChild(chart, "legend"),
			smooth: chartEnabled(firstDescendant(seriesPlot, "smooth")),
			showValues: chartEnabled(firstDescendant(seriesPlot, "showVal")),
		},
	} as const;
}

export function chartSeriesName(series: XmlElement) {
	const tx = firstChild(series, "tx");
	return tx ? xmlText(firstDescendant(tx, "v")).slice(0, 200) : "";
}

function cachedPoints(series: XmlElement, key: "val" | "cat") {
	const source = firstChild(series, key);
	const reference = source && childElements(source)[0];
	if (!reference) return null;
	const cache =
		firstChild(reference, "strCache") ??
		firstChild(reference, "numCache") ??
		reference;
	const count = Number(chartAttribute(firstChild(cache, "ptCount"), "val"));
	if (!Number.isInteger(count) || count < 1 || count > 500) return null;
	const points = Array<string>(count).fill("");
	for (const point of childElements(cache, "pt")) {
		const index = Number(attr(point, "idx"));
		if (Number.isInteger(index) && index >= 0 && index < count)
			points[index] = xmlText(firstChild(point, "v")).slice(0, 200);
	}
	return points;
}

export function slideChartData(
	chart: Extract<ReturnType<typeof officeChart>, { series: XmlElement[] }>,
): OsSlideChart | null {
	if (!chart.series.length || chart.series.length > 16) return null;
	const categories = cachedPoints(chart.series[0]!, "cat");
	if (!categories) return null;
	const series: OsSlideChart["series"] = [];
	for (const item of chart.series) {
		const labels = cachedPoints(item, "cat");
		const values = cachedPoints(item, "val")?.map((point) =>
			point.trim() ? Number(point) : NaN,
		);
		if (
			!labels ||
			labels.length !== categories.length ||
			labels.some((label, index) => label !== categories[index]) ||
			!values ||
			values.length !== categories.length ||
			!values.every(Number.isFinite)
		)
			return null;
		series.push({ name: chartSeriesName(item), values });
	}
	return { ...chart.options, categories, series };
}
