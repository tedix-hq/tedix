import {
	humanizeSlug,
	type InferredLayout,
	isNumericString,
	parseNumericString,
	selectTableColumns,
	type TableCandidate,
	type UiVisualKind,
} from "./codemode-ui-normalize";

interface ChartSeriesSpec {
	key: string;
	label: string;
	color: "chart-1" | "chart-2" | "chart-3" | "chart-4" | "chart-5" | "chart-6";
}

interface ChartCandidate {
	table: TableCandidate;
	data: Record<string, unknown>[];
	variant: "area" | "bar" | "donut" | "line";
	xKey?: string;
	yKeys?: string[];
	series?: ChartSeriesSpec[];
	nameKey?: string;
	valueKey?: string;
}

export function findChartCandidate(
	table: TableCandidate | null,
	visualKind: UiVisualKind,
): ChartCandidate | null {
	if (!table) return null;
	if (visualKind === "timeSeries") return findTimeSeriesChartCandidate(table);
	if (visualKind === "categoricalCounts") {
		return findCategoricalChartCandidate(table);
	}
	if (visualKind === "rankedMetrics")
		return findRankedMetricChartCandidate(table);
	return (
		findTimeSeriesChartCandidate(table) ??
		(visualKind === "chart"
			? (findCategoricalChartCandidate(table) ??
				findRankedMetricChartCandidate(table))
			: null)
	);
}

function findTimeSeriesChartCandidate(
	table: TableCandidate,
): ChartCandidate | null {
	const xKey = findTimeKey(table.rows);
	if (!xKey) return null;
	const yKeys = findNumericChartKeys(table.rows, xKey).slice(0, 4);
	if (yKeys.length === 0) return null;
	const data = table.rows
		.flatMap((row) => {
			const point: Record<string, unknown> = {
				[xKey]: stringifyChartLabel(row[xKey]),
			};
			for (const key of yKeys) {
				const numeric = numericChartValue(row[key]);
				if (numeric !== null) point[key] = numeric;
			}
			return Object.keys(point).length > 1 ? [point] : [];
		})
		.sort((left, right) => {
			const leftTime = Date.parse(String(left[xKey] ?? ""));
			const rightTime = Date.parse(String(right[xKey] ?? ""));
			if (!Number.isFinite(leftTime) || !Number.isFinite(rightTime)) return 0;
			return leftTime - rightTime;
		})
		.slice(0, 120);
	if (data.length < 2) return null;
	return {
		table,
		data,
		variant: yKeys.length > 2 ? "area" : "line",
		xKey,
		yKeys,
		series: yKeys.map((key, index) => ({
			key,
			label: humanizeSlug(key),
			color: chartColorToken(index),
		})),
	};
}

function findCategoricalChartCandidate(
	table: TableCandidate,
): ChartCandidate | null {
	const categoryKey = findStatusKey(table.rows) ?? findCategoryKey(table.rows);
	if (!categoryKey) return null;
	const countKey = findCountMetricKey(table.rows, categoryKey);
	const data = countKey
		? table.rows
				.flatMap((row) => {
					const label = stringifyChartLabel(row[categoryKey]);
					const value = numericChartValue(row[countKey]);
					return label && value !== null ? [{ label, value }] : [];
				})
				.sort((left, right) => Number(right.value) - Number(left.value))
		: deriveCategoryCounts(table.rows, categoryKey);
	if (data.length < 2) return null;
	return {
		table,
		data: data.slice(0, 20),
		variant: "bar",
		xKey: "label",
		yKeys: ["value"],
		nameKey: "label",
		valueKey: "value",
		series: [
			{
				key: "value",
				label: humanizeSlug(countKey ?? "count"),
				color: "chart-1",
			},
		],
	};
}

function findRankedMetricChartCandidate(
	table: TableCandidate,
): ChartCandidate | null {
	const labelKey = findLabelKey(table.rows);
	const metricKey = findRankingMetricKey(table.rows);
	if (!labelKey || !metricKey || labelKey === metricKey) return null;
	const data = table.rows
		.flatMap((row) => {
			const label = stringifyChartLabel(row[labelKey]);
			const value = numericChartValue(row[metricKey]);
			return label && value !== null ? [{ label, value }] : [];
		})
		.sort((left, right) => Number(right.value) - Number(left.value))
		.slice(0, 20);
	if (data.length < 2) return null;
	return {
		table,
		data,
		variant: "bar",
		xKey: "label",
		yKeys: ["value"],
		series: [
			{ key: "value", label: humanizeSlug(metricKey), color: "chart-1" },
		],
	};
}

export function buildChartLayout(
	title: string,
	summary: string | undefined,
	chart: ChartCandidate,
): InferredLayout {
	return {
		viewData: { chartData: chart.data },
		layoutSpec: {
			root: "shell",
			elements: {
				shell: {
					type: "Stack",
					props: { gap: 3 },
					children: [
						"title",
						...(summary ? ["summary"] : []),
						"chart",
						"table",
					],
				},
				title: {
					type: "Text",
					props: { text: title, variant: "default" },
					children: [],
				},
				...(summary
					? {
							summary: {
								type: "Text",
								props: { text: summary, variant: "muted" },
								children: [],
							},
						}
					: {}),
				chart: {
					type: "DataChart",
					props: {
						data: { $state: "/_view/chartData" },
						variant: chart.variant,
						...(chart.xKey ? { xKey: chart.xKey } : {}),
						...(chart.yKeys ? { yKeys: chart.yKeys } : {}),
						...(chart.series ? { series: chart.series } : {}),
						...(chart.nameKey ? { nameKey: chart.nameKey } : {}),
						...(chart.valueKey ? { valueKey: chart.valueKey } : {}),
						height: 260,
						showLegend: (chart.series?.length ?? 0) > 1,
						showTooltip: true,
						stacked: false,
					},
					children: [],
				},
				table: {
					type: "DataTable",
					props: {
						columns: selectTableColumns(chart.table.rows),
						data: { $state: chart.table.path },
						pageSize: 10,
						striped: true,
						compact: true,
					},
					children: [],
				},
			},
		},
	};
}

function findTimeKey(rows: Record<string, unknown>[]): string | null {
	const keys = Array.from(new Set(rows.flatMap((row) => Object.keys(row))));
	return (
		keys.find((key) =>
			/^(date|time|timestamp|day|week|month|period|createdAt|updatedAt|created|updated)$/i.test(
				key,
			),
		) ?? null
	);
}

function findNumericChartKeys(
	rows: Record<string, unknown>[],
	excludeKey: string,
): string[] {
	const keys = Array.from(new Set(rows.flatMap((row) => Object.keys(row))));
	return keys.filter(
		(key) =>
			key !== excludeKey &&
			rows.some((row) => numericChartValue(row[key]) !== null),
	);
}

function findCategoryKey(rows: Record<string, unknown>[]): string | null {
	const keys = Array.from(new Set(rows.flatMap((row) => Object.keys(row))));
	return (
		keys.find((key) =>
			/^(category|type|kind|provider|source|app|tool|namespace|label|name)$/i.test(
				key,
			),
		) ?? null
	);
}

function findCountMetricKey(
	rows: Record<string, unknown>[],
	excludeKey: string,
): string | null {
	return (
		findNumericChartKeys(rows, excludeKey).find((key) =>
			/(count|total|calls|usage|value|score|amount|tokens|cost|errors|failures|successes)$/i.test(
				key,
			),
		) ?? null
	);
}

function deriveCategoryCounts(
	rows: Record<string, unknown>[],
	categoryKey: string,
): Array<Record<string, unknown>> {
	const counts = new Map<string, number>();
	for (const row of rows) {
		const label = stringifyChartLabel(row[categoryKey]);
		if (!label) continue;
		counts.set(label, (counts.get(label) ?? 0) + 1);
	}
	return Array.from(counts.entries())
		.map(([label, value]) => ({ label, value }))
		.sort((left, right) => Number(right.value) - Number(left.value));
}

function numericChartValue(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") return parseNumericString(value);
	return null;
}

function stringifyChartLabel(value: unknown): string {
	if (typeof value === "string" && value.trim()) return value.trim();
	if (typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}
	return "";
}

function chartColorToken(
	index: number,
): "chart-1" | "chart-2" | "chart-3" | "chart-4" | "chart-5" | "chart-6" {
	return `chart-${(index % 6) + 1}` as
		| "chart-1"
		| "chart-2"
		| "chart-3"
		| "chart-4"
		| "chart-5"
		| "chart-6";
}

export function findStatusKey(rows: Record<string, unknown>[]): string | null {
	const keys = Array.from(new Set(rows.flatMap((row) => Object.keys(row))));
	return (
		keys.find((key) =>
			/^(status|state|stage|phase|result|outcome|health|severity)$/i.test(key),
		) ?? null
	);
}

export function findLabelKey(rows: Record<string, unknown>[]): string | null {
	const keys = Array.from(new Set(rows.flatMap((row) => Object.keys(row))));
	return (
		keys.find((key) =>
			/^(name|title|label|provider|source|app|tool|namespace)$/i.test(key),
		) ??
		keys.find((key) => rows.some((row) => typeof row[key] === "string")) ??
		null
	);
}

export function findRankingMetricKey(
	rows: Record<string, unknown>[],
): string | null {
	const keys = Array.from(new Set(rows.flatMap((row) => Object.keys(row))));
	const numericKeys = keys.filter((key) =>
		rows.some(
			(row) => typeof row[key] === "number" || isNumericString(row[key]),
		),
	);
	return (
		numericKeys.find((key) =>
			/(score|rank|count|total|value|amount|usage|calls|tokens|cost|errors|failures|successes|latency|duration|progress|percent|rate)$/i.test(
				key,
			),
		) ?? null
	);
}
