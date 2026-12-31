import type {
	OsChartOptions,
	OsWorkbookChart,
	OsWorkbookCell,
	OsWorkbookSheet,
} from "../schemas/os-output-workbook";
import { parseWorkbookRange } from "@tedix/api-contract/utils/os-workbook-pivot";

export interface WorkbookChartSeries {
	name: string;
	values: number[];
}

export interface WorkbookChartData {
	categories: string[];
	series: WorkbookChartSeries[];
}

const CHART_COLORS = ["#2563eb", "#16a34a", "#f97316", "#dc2626", "#7c3aed"];
const escapeXml = (value: string) =>
	value
		.replace(
			/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/gu,
			"",
		)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

const display = (cell: OsWorkbookCell | null | undefined): string => {
	if (!cell || cell.value == null || cell.value === "") return "";
	if (typeof cell.value === "boolean") return cell.value ? "TRUE" : "FALSE";
	return String(cell.value);
};

function numericValue(cell: OsWorkbookCell | null | undefined): number | null {
	const value = cell?.value;
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function chartData(
	sheet: OsWorkbookSheet,
	chart: OsWorkbookChart,
): WorkbookChartData | null {
	const range = parseWorkbookRange(chart.range);
	if (
		!range ||
		(range.rowEnd - range.rowStart + 1) *
			(range.columnEnd - range.columnStart + 1) >
			200_000
	)
		return null;
	const rows = sheet.rows.slice(range.rowStart, range.rowEnd + 1);
	if (chart.firstRowHeaders) rows.shift();
	const useLabels = chart.firstColLabels && range.columnStart < range.columnEnd;
	const firstColumn = range.columnStart + (useLabels ? 1 : 0);
	const categories = rows.map((row, index) =>
		useLabels
			? display(row[range.columnStart]) || String(range.rowStart + index + 1)
			: String(range.rowStart + index + 1),
	);
	const series: WorkbookChartSeries[] = [];
	for (let column = firstColumn; column <= range.columnEnd; column++) {
		const values = rows.map((row) => numericValue(row[column]) ?? 0);
		if (!rows.some((row) => numericValue(row[column]) !== null)) continue;
		series.push({
			name:
				chart.firstRowHeaders && sheet.rows[range.rowStart]?.[column]
					? display(sheet.rows[range.rowStart]?.[column])
					: (chart.seriesNames?.[column - firstColumn] ??
						sheet.columns[column]?.label ??
						`Series ${column + 1}`),
			values,
		});
	}
	return series.length ? { categories, series } : null;
}

/** Round amounts from zero to the largest value, at most six of them. */
function axisTicks(low: number, high: number): number[] {
	const rough = (high - low) / 5;
	const magnitude = 10 ** Math.floor(Math.log10(rough));
	const step =
		[1, 2, 2.5, 5, 10].find((nice) => nice * magnitude >= rough * 0.999)! *
		magnitude;
	if (!(step > 0 && Number.isFinite(step))) return [low, high];
	const ticks: number[] = [];
	for (
		let index = Math.floor(low / step + 1e-9);
		index <= Math.ceil(high / step - 1e-9);
		index++
	)
		ticks.push(Number((index * step).toPrecision(12)));
	return ticks;
}

const pieTotal = (values: readonly number[]) =>
	values.reduce((sum, value) => sum + Math.max(0, value), 0);

const tickLabel = (value: number) =>
	Math.abs(value) >= 1e6
		? `${Number((value / 1e6).toPrecision(6))}M`
		: String(value);

export function chartSvg(
	chart: OsChartOptions & Partial<Pick<OsWorkbookChart, "width" | "height">>,
	data: WorkbookChartData | null,
	presentation = false,
): string {
	const width = presentation ? 960 : Math.max(180, (chart.width ?? 520) - 24);
	const height = presentation ? 500 : Math.max(120, (chart.height ?? 320) - 66);
	if (!data)
		return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="No chart data"><text x="12" y="28" fill="currentColor">Add numeric values beside labels to chart them.</text></svg>`;
	let min = 0;
	let maxValue = 0;
	if (chart.type === "stackedBar") {
		for (let row = 0; row < data.categories.length; row += 1) {
			let positive = 0;
			let negative = 0;
			for (const series of data.series) {
				const value = series.values[row] ?? 0;
				if (value < 0) negative += value;
				else positive += value;
			}
			min = Math.min(min, negative);
			maxValue = Math.max(maxValue, positive);
		}
	} else {
		for (const series of data.series)
			for (const value of series.values) {
				min = Math.min(min, value);
				maxValue = Math.max(maxValue, value);
			}
	}
	const ticks = axisTicks(min, maxValue === min ? min + 1 : maxValue);
	min = ticks[0]!;
	const max = ticks.at(-1)!;
	const pie = chart.type === "pie";
	const bar = chart.type === "stackedBar";
	const column = chart.type === "column";
	const left = presentation ? (bar ? 250 : 92) : bar ? 72 : pie ? 8 : 48;
	const top = presentation ? 85 : 14;
	const right = presentation
		? pie && chart.legend
			? 525
			: 860
		: pie && chart.legend
			? width * 0.55
			: width - 8;
	const bottom = height - (presentation ? 75 : 30);
	const plotWidth = Math.max(1, right - left);
	const plotHeight = Math.max(1, bottom - top);
	const categoryWidth = plotWidth / Math.max(1, data.categories.length);
	const pointX = (index: number) =>
		column
			? left + (index + 0.5) * categoryWidth
			: left +
				(data.categories.length <= 1
					? plotWidth / 2
					: (index / (data.categories.length - 1)) * plotWidth);
	const y = (value: number) =>
		bottom - ((value - min) / (max - min)) * plotHeight;
	const x = (value: number) => left + ((value - min) / (max - min)) * plotWidth;
	const colors = data.series.map(
		(_series, index) => CHART_COLORS[index % CHART_COLORS.length]!,
	);
	let marks = "";
	if (pie) {
		const slices = data.series[0]?.values ?? [];
		const sliceColors = CHART_COLORS;
		const total = pieTotal(slices);
		const radius = Math.min(plotWidth, plotHeight) * 0.42;
		const cx = left + plotWidth / 2;
		const cy = top + plotHeight / 2;
		const positiveSlices = slices.filter((value) => value > 0).length;
		if (total > 0 && positiveSlices === 1) {
			const index = slices.findIndex((value) => value > 0);
			marks = `<circle cx="${cx}" cy="${cy}" r="${radius}" fill="${sliceColors[index % sliceColors.length]}"/>`;
		} else {
			let angle = -Math.PI / 2;
			marks = slices
				.map((value, index) => {
					const portion = total > 0 ? Math.max(0, value) / total : 0;
					const next = angle + portion * Math.PI * 2;
					const x1 = cx + radius * Math.cos(angle);
					const y1 = cy + radius * Math.sin(angle);
					const x2 = cx + radius * Math.cos(next);
					const y2 = cy + radius * Math.sin(next);
					const large = portion > 0.5 ? 1 : 0;
					angle = next;
					return portion
						? `<path d="M ${cx} ${cy} L ${x1} ${y1} A ${radius} ${radius} 0 ${large} 1 ${x2} ${y2} Z" fill="${sliceColors[index % sliceColors.length]}"/>`
						: "";
				})
				.join("");
		}
	} else if (chart.type === "stackedBar") {
		const rowHeight = plotHeight / Math.max(1, data.categories.length);
		marks = data.categories
			.map((_category, row) => {
				let positive = 0;
				let negative = 0;
				return data.series
					.map((series, index) => {
						const value = series.values[row] ?? 0;
						const start = value < 0 ? negative : positive;
						const end = start + value;
						if (value < 0) negative = end;
						else positive = end;
						const startX = x(start);
						const endX = x(end);
						return `<rect x="${Math.min(startX, endX)}" y="${top + row * rowHeight + rowHeight * 0.16}" width="${Math.abs(endX - startX)}" height="${Math.max(1, rowHeight * 0.68)}" fill="${colors[index]}"/>`;
					})
					.join("");
			})
			.join("");
	} else if (column) {
		const barWidth = (categoryWidth * 0.72) / data.series.length;
		marks = data.series
			.map((series, seriesIndex) =>
				series.values
					.map((value, index) => {
						const leftEdge =
							pointX(index) - categoryWidth * 0.36 + seriesIndex * barWidth;
						const valueY = y(value);
						const zeroY = y(0);
						const label = chart.showValues
							? `<text x="${leftEdge + barWidth / 2}" y="${value < 0 ? valueY + 12 : valueY - 3}" text-anchor="middle" font-size="${presentation ? 16 : 10}" fill="currentColor">${value}</text>`
							: "";
						return `<rect x="${leftEdge}" y="${Math.min(valueY, zeroY)}" width="${barWidth}" height="${Math.abs(valueY - zeroY)}" fill="${colors[seriesIndex]}"><title>${escapeXml(`${data.categories[index]} · ${series.name}`)}: ${value}</title></rect>${label}`;
					})
					.join(""),
			)
			.join("");
	} else {
		marks = data.series
			.map((series, seriesIndex) => {
				const points = series.values
					.map((value, index) => `${pointX(index)},${y(value)}`)
					.join(" ");
				const line = `<polyline points="${points}" fill="none" stroke="${colors[seriesIndex]}" stroke-width="2"/>`;
				if (chart.type === "area") {
					const zero = y(0);
					const area = `${left},${zero} ${points} ${pointX(series.values.length - 1)},${zero}`;
					return `<polygon points="${area}" fill="${colors[seriesIndex]}" fill-opacity="0.16"/>${line}`;
				}
				return line;
			})
			.join("");
	}
	const labelStep = Math.max(1, Math.ceil(data.categories.length / 6));
	const trim = (label: string, length: number) =>
		label.length > length ? `${label.slice(0, length - 1)}…` : label;
	const categoryLabels =
		chart.type === "stackedBar"
			? data.categories
					.map((value, index) => ({ value, index }))
					.filter(({ index }) => index % labelStep === 0)
					.map(({ value, index }) => {
						const label = trim(value, presentation ? 25 : 12);
						const rowHeight = plotHeight / Math.max(1, data.categories.length);
						return `<text x="${left - 6}" y="${top + rowHeight * (index + 0.5) + 3}" text-anchor="end" fill="currentColor" font-size="${presentation ? 16 : 10}">${escapeXml(label)}</text>`;
					})
					.join("")
			: data.categories
					.map((value, index) => ({ value, index }))
					.filter(({ index }) => index % labelStep === 0)
					.map(({ value, index }) => {
						const point = pointX(index);
						const label = trim(value, presentation ? 27 : 14);
						const words = presentation
							? (label.match(/.{1,14}(?:\s|$)|.{1,14}/g) ?? [])
							: [label];
						return `<text x="${point}" y="${presentation ? bottom + 23 : height - 7}" text-anchor="middle" fill="currentColor" font-size="${presentation ? 16 : 10}">${words.map((word, line) => `<tspan x="${point}" dy="${line === 0 ? 0 : 18}">${escapeXml(word.trim())}</tspan>`).join("")}</text>`;
					})
					.join("");
	const legendEntries = chart.legend
		? chart.type === "pie"
			? data.categories.map((category, index) => ({
					name: category,
					color: CHART_COLORS[index % CHART_COLORS.length]!,
				}))
			: data.series.map((series, index) => ({
					name: series.name,
					color: colors[index]!,
				}))
		: [];
	const legend = presentation
		? legendEntries
				.slice(0, pie ? 12 : 4)
				.map(({ name, color }, index) => {
					const legendX = pie ? 545 : 36 + 226 * index;
					const legendY = pie ? 103 + 29 * index : 61;
					return `<rect x="${legendX}" y="${legendY - 12}" width="14" height="14" fill="${color}"/><text x="${legendX + 21}" y="${legendY}" fill="currentColor" font-size="16">${escapeXml(trim(name, pie ? 40 : 21))}</text>`;
				})
				.join("")
		: pie
			? legendEntries
					.slice(0, 12)
					.map(({ name, color }, index) => {
						const values = data.series[0]?.values ?? [];
						const share =
							(Math.max(0, values[index] ?? 0) / (pieTotal(values) || 1)) * 100;
						const legendY = top + 14 + index * 18;
						return `<rect x="${right + 8}" y="${legendY - 9}" width="10" height="10" fill="${color}"/><text x="${right + 24}" y="${legendY}" fill="currentColor" font-size="11">${escapeXml(trim(name, 18))} · ${Math.round(share)}%</text>`;
					})
					.join("")
			: legendEntries
					.map(
						(series, index) =>
							`<text x="${left + index * 110}" y="12" fill="${series.color}" font-size="11">${escapeXml(series.name)}</text>`,
					)
					.join("");
	const axes =
		chart.type === "pie"
			? ""
			: chart.type === "stackedBar"
				? `<line x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}" stroke="currentColor" opacity=".28"/><line x1="${x(0)}" y1="${top}" x2="${x(0)}" y2="${bottom}" stroke="currentColor" opacity=".28"/>`
				: `<line x1="${left}" y1="${y(0)}" x2="${right}" y2="${y(0)}" stroke="currentColor" opacity=".28"/><line x1="${left}" y1="${top}" x2="${left}" y2="${bottom}" stroke="currentColor" opacity=".28"/>`;
	const size = presentation ? 16 : 10;
	const grid = pie
		? ""
		: ticks
				.map((tick) =>
					bar
						? `<line x1="${x(tick)}" y1="${top}" x2="${x(tick)}" y2="${bottom}" stroke="currentColor" opacity=".1"/><text x="${x(tick)}" y="${bottom + size + 6}" text-anchor="middle" fill="currentColor" font-size="${size}">${tickLabel(tick)}</text>`
						: `<line x1="${left}" y1="${y(tick)}" x2="${right}" y2="${y(tick)}" stroke="currentColor" opacity=".1"/><text x="${left - 6}" y="${y(tick) + size / 3}" text-anchor="end" fill="currentColor" font-size="${size}">${tickLabel(tick)}</text>`,
				)
				.join("");
	const title = escapeXml(chart.title || "Spreadsheet chart");
	const backdrop = presentation
		? `<rect width="${width}" height="${height}" fill="white"/><text x="36" y="37" fill="currentColor" font-size="24" font-weight="bold">${escapeXml(trim(chart.title || "Spreadsheet chart", 64))}</text>`
		: "";
	const attributes = presentation
		? ` xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" color="#172033" font-family="Arial, sans-serif"`
		: "";
	const axisTitles =
		presentation && !pie
			? `<text x="${(left + right) / 2}" y="${height - 8}" text-anchor="middle" fill="currentColor" font-size="16">${escapeXml(chart.xAxisTitle)}</text><text x="24" y="${(top + bottom) / 2}" transform="rotate(-90 24 ${(top + bottom) / 2})" text-anchor="middle" fill="currentColor" font-size="16">${escapeXml(chart.yAxisTitle)}</text>`
			: "";
	return `<svg${attributes} viewBox="0 0 ${width} ${height}" role="img" aria-label="${title}">${backdrop}<g>${grid}</g>${axes}${marks}<g>${pie && chart.legend ? "" : categoryLabels}</g><g>${legend}</g>${axisTitles}</svg>`;
}

export function slideChartMarkup(chart: OsChartOptions & WorkbookChartData) {
	const title =
		chart.title || (chart.series.length === 1 ? chart.series[0]!.name : "");
	return chartSvg({ ...chart, title }, chart, true).replace(
		'width="960" height="500"',
		'width="100%" height="100%"',
	);
}
