import type {
	OsWorkbook,
	OsWorkbookChart,
	OsWorkbookCell,
	OsWorkbookPivot,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	buildOsWorkbookPivotRows,
	parseWorkbookRange,
} from "@tedix/api-contract/utils/os-workbook-pivot";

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
					: (sheet.columns[column]?.label ?? `Series ${column + 1}`),
			values,
		});
	}
	return series.length ? { categories, series } : null;
}

export function chartSvg(
	chart: OsWorkbookChart,
	data: WorkbookChartData | null,
): string {
	const width = Math.max(180, chart.width - 24);
	const height = Math.max(120, chart.height - 66);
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
	const max = maxValue === min ? min + 1 : maxValue;
	const left = chart.type === "stackedBar" ? 72 : 36;
	const top = 14;
	const right = width - 8;
	const bottom = height - 30;
	const plotWidth = Math.max(1, right - left);
	const plotHeight = Math.max(1, bottom - top);
	const y = (value: number) =>
		bottom - ((value - min) / (max - min)) * plotHeight;
	const x = (value: number) => left + ((value - min) / (max - min)) * plotWidth;
	const colors = data.series.map(
		(_series, index) => CHART_COLORS[index % CHART_COLORS.length]!,
	);
	let marks = "";
	if (chart.type === "pie") {
		const slices = data.series[0]?.values ?? [];
		const total = slices.reduce((sum, value) => sum + Math.max(0, value), 0);
		const radius = Math.min(plotWidth, plotHeight) * 0.42;
		const cx = left + plotWidth / 2;
		const cy = top + plotHeight / 2;
		const positiveSlices = slices.filter((value) => value > 0).length;
		if (total > 0 && positiveSlices === 1) {
			const index = slices.findIndex((value) => value > 0);
			marks = `<circle cx="${cx}" cy="${cy}" r="${radius}" fill="${colors[index % colors.length]}"/>`;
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
						? `<path d="M ${cx} ${cy} L ${x1} ${y1} A ${radius} ${radius} 0 ${large} 1 ${x2} ${y2} Z" fill="${colors[index % colors.length]}"/>`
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
	} else {
		const pointX = (index: number) =>
			left +
			(data.categories.length <= 1
				? plotWidth / 2
				: (index / (data.categories.length - 1)) * plotWidth);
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
	const categoryLabels =
		chart.type === "stackedBar"
			? data.categories
					.map((value, index) => ({ value, index }))
					.filter(({ index }) => index % labelStep === 0)
					.map(({ value, index }) => {
						const label = value.length > 12 ? `${value.slice(0, 11)}…` : value;
						const rowHeight = plotHeight / Math.max(1, data.categories.length);
						return `<text x="${left - 6}" y="${top + rowHeight * (index + 0.5) + 3}" text-anchor="end" fill="currentColor" font-size="10">${escapeXml(label)}</text>`;
					})
					.join("")
			: data.categories
					.map((value, index) => ({ value, index }))
					.filter(({ index }) => index % labelStep === 0)
					.map(({ value, index }) => {
						const point =
							left +
							(data.categories.length <= 1
								? plotWidth / 2
								: (index / (data.categories.length - 1)) * plotWidth);
						const label = value.length > 14 ? `${value.slice(0, 13)}…` : value;
						return `<text x="${point}" y="${height - 7}" text-anchor="middle" fill="currentColor" font-size="10">${escapeXml(label)}</text>`;
					})
					.join("");
	const legend = chart.legend
		? (chart.type === "pie"
				? data.categories.map((category, index) => ({
						name: category,
						color: CHART_COLORS[index % CHART_COLORS.length]!,
					}))
				: data.series.map((series, index) => ({
						name: series.name,
						color: colors[index]!,
					}))
			)
				.map(
					(series, index) =>
						`<text x="${left + index * 110}" y="12" fill="${series.color}" font-size="11">${escapeXml(series.name)}</text>`,
				)
				.join("")
		: "";
	const axes =
		chart.type === "pie"
			? ""
			: chart.type === "stackedBar"
				? `<line x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}" stroke="currentColor" opacity=".28"/><line x1="${x(0)}" y1="${top}" x2="${x(0)}" y2="${bottom}" stroke="currentColor" opacity=".28"/>`
				: `<line x1="${left}" y1="${y(0)}" x2="${right}" y2="${y(0)}" stroke="currentColor" opacity=".28"/><line x1="${left}" y1="${top}" x2="${left}" y2="${bottom}" stroke="currentColor" opacity=".28"/>`;
	return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(chart.title || "Spreadsheet chart")}">${axes}${marks}<g>${categoryLabels}</g><g>${legend}</g></svg>`;
}

export function refreshPivotSheet(
	source: OsWorkbookSheet,
	pivot: OsWorkbookPivot,
	id = `pivot-${crypto.randomUUID()}`,
	name = "Pivot",
): OsWorkbookSheet | null {
	const workbook: OsWorkbook = {
		activeSheetId: source.id,
		sheets: [source],
	};
	const result = buildOsWorkbookPivotRows(workbook, pivot);
	if (!result) return null;
	return {
		id,
		name,
		columns: result.columns.map((label, index) => ({
			id: `pivot-${index}`,
			label,
			width: 120,
		})),
		rows: result.rows,
		frozenRows: 0,
		frozenColumns: 0,
		pivot,
	};
}
