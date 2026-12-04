import type {
	OsWorkbook,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-workspaces";
import {
	buildOsWorkbookPivotRows,
	parseWorkbookRange,
	refreshOsWorkbookPivots,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import { describe, expect, it } from "vite-plus/test";
import { chartData, chartSvg } from "./workbook-visuals";

const sheet = (
	id: string,
	name: string,
	columns: string[],
	rows: Array<Array<string | number>>,
): OsWorkbookSheet => ({
	id,
	name,
	columns: columns.map((label, index) => ({
		id: `${id}-${index}`,
		label,
		width: 120,
	})),
	rows: rows.map((row) =>
		row.map((input) => ({
			input: String(input),
			value: input,
		})),
	),
	frozenRows: 0,
	frozenColumns: 0,
});

describe("workbook visual data", () => {
	it("parses and normalizes a cell range", () => {
		expect(parseWorkbookRange("$C$8:A2")).toEqual({
			rowStart: 1,
			rowEnd: 7,
			columnStart: 0,
			columnEnd: 2,
		});
		expect(parseWorkbookRange("A0:B2")).toBeNull();
	});

	it("builds chart series from the canonical workbook values", () => {
		const source = sheet(
			"sales",
			"Sales",
			["Region", "North", "South"],
			[
				["East", 10, 7],
				["West", 5, 12],
			],
		);
		expect(
			chartData(source, {
				id: "chart-1",
				type: "line",
				range: "A1:C2",
				title: "Sales",
				xAxisTitle: "",
				yAxisTitle: "",
				legend: true,
				firstRowHeaders: false,
				firstColLabels: true,
				smooth: false,
				x: 400,
				y: 22,
				width: 520,
				height: 320,
			}),
		).toEqual({
			categories: ["East", "West"],
			series: [
				{ name: "North", values: [10, 5] },
				{ name: "South", values: [7, 12] },
			],
		});
	});

	it("renders negative and positive stacked-bar segments on opposite sides of zero", () => {
		const source = sheet(
			"budget",
			"Budget",
			["Category", "Plan", "Actual"],
			[
				["Loss", -5, -7],
				["Gain", 8, 4],
			],
		);
		const chart = {
			id: "budget-chart",
			type: "stackedBar" as const,
			range: "A1:C2",
			title: "Budget",
			xAxisTitle: "",
			yAxisTitle: "",
			legend: true,
			firstRowHeaders: false,
			firstColLabels: true,
			smooth: false,
			x: 0,
			y: 0,
			width: 520,
			height: 320,
		};
		const svg = chartSvg(chart, chartData(source, chart));
		const widths = [...svg.matchAll(/<rect[^>]*width="([^"]+)"/g)].map(
			(match) => Number(match[1]),
		);
		expect(widths).toHaveLength(4);
		expect(widths.every((width) => width > 0)).toBe(true);
		expect(svg).toContain('text-anchor="end"');
	});

	it("renders a single positive pie slice as a filled circle", () => {
		const source = sheet(
			"sales",
			"Sales",
			["Category", "Value"],
			[
				["A", 10],
				["B", 0],
			],
		);
		const chart = {
			id: "sales-pie",
			type: "pie" as const,
			range: "A1:B2",
			title: "Sales",
			xAxisTitle: "",
			yAxisTitle: "",
			legend: true,
			firstRowHeaders: false,
			firstColLabels: true,
			smooth: false,
			x: 0,
			y: 0,
			width: 520,
			height: 320,
		};
		const svg = chartSvg(chart, chartData(source, chart));
		expect(svg).toContain("<circle ");
		expect(svg).toContain('fill="#2563eb"');
		expect(svg).not.toContain("<path ");
	});

	it("declines chart ranges that exceed the bounded render area", () => {
		const source = sheet(
			"wide",
			"Wide",
			Array.from({ length: 702 }, (_, index) => `Column ${index + 1}`),
			[],
		);
		expect(
			chartData(source, {
				id: "large-chart",
				type: "line",
				range: "A1:ZZ400",
				title: "",
				xAxisTitle: "",
				yAxisTitle: "",
				legend: true,
				firstRowHeaders: false,
				firstColLabels: true,
				smooth: false,
				x: 0,
				y: 0,
				width: 520,
				height: 320,
			}),
		).toBeNull();
	});

	it("builds a grouped pivot with row and column totals", () => {
		const source = sheet(
			"sales",
			"Sales",
			["Region", "Channel", "Revenue"],
			[
				["North", "Web", 10],
				["North", "Retail", 5],
				["South", "Web", 20],
			],
		);
		const pivot = {
			sourceSheetId: "sales",
			sourceRange: "A1:C3",
			rowField: "Region",
			columnField: "Channel",
			valueField: "Revenue",
			aggregate: "sum" as const,
			showRowTotals: true,
			showColumnTotals: true,
			filterField: "",
			filterValues: [],
		};
		const result = buildOsWorkbookPivotRows(
			{ activeSheetId: "sales", sheets: [source] },
			pivot,
		);
		expect(result?.columns).toEqual(["Region", "Retail", "Web", "Grand Total"]);
		expect(result?.rows.map((row) => row.map((cell) => cell?.value))).toEqual([
			["North", 5, 10, 15],
			["South", 0, 20, 20],
			["Grand Total", 5, 30, 35],
		]);
	});

	it("keeps blanks out of numeric aggregates and counts non-blank values", () => {
		const source = sheet(
			"sales",
			"Sales",
			["Region", "Revenue"],
			[
				["North", 10],
				["North", "not a number"],
				["North", ""],
			],
		);
		const workbook = { activeSheetId: "sales", sheets: [source] };
		const pivot = {
			sourceSheetId: "sales",
			sourceRange: "A1:B3",
			rowField: "Region",
			columnField: "",
			valueField: "Revenue",
			aggregate: "sum" as const,
			showRowTotals: true,
			showColumnTotals: true,
			filterField: "",
			filterValues: [],
		};
		expect(
			buildOsWorkbookPivotRows(workbook, pivot)?.rows.map((row) =>
				row.map((cell) => cell?.value),
			),
		).toEqual([
			["North", 10],
			["Grand Total", 10],
		]);
		expect(
			buildOsWorkbookPivotRows(workbook, {
				...pivot,
				aggregate: "count",
			})?.rows.map((row) => row.map((cell) => cell?.value)),
		).toEqual([
			["North", 2],
			["Grand Total", 2],
		]);
	});

	it("rejects an oversized pivot source before scanning its cells", () => {
		const source = sheet(
			"wide",
			"Wide",
			Array.from({ length: 702 }, (_, index) => `Column ${index + 1}`),
			[],
		);
		expect(
			buildOsWorkbookPivotRows(
				{ activeSheetId: "wide", sheets: [source] },
				{
					sourceSheetId: "wide",
					sourceRange: "A1:ZZ400",
					rowField: "Column 1",
					columnField: "",
					valueField: "Column 2",
					aggregate: "sum",
					showRowTotals: true,
					showColumnTotals: true,
					filterField: "",
					filterValues: [],
				},
			),
		).toBeNull();
	});

	it("refreshes the stored pivot rows when its source values change", () => {
		const source = sheet(
			"sales",
			"Sales",
			["Region", "Revenue"],
			[
				["North", 10],
				["South", 20],
			],
		);
		const pivotSheet: OsWorkbookSheet = {
			...sheet("summary", "Summary", ["Region", "Sum"], []),
			pivot: {
				sourceSheetId: "sales",
				sourceRange: "A1:B2",
				rowField: "Region",
				columnField: "",
				valueField: "Revenue",
				aggregate: "sum",
				showRowTotals: true,
				showColumnTotals: true,
				filterField: "",
				filterValues: [],
			},
		};
		const workbook: OsWorkbook = {
			activeSheetId: "summary",
			sheets: [source, pivotSheet],
		};
		const result = refreshOsWorkbookPivots(workbook);
		expect(
			result.sheets[1]!.rows.map((row) => row.map((cell) => cell?.value)),
		).toEqual([
			["North", 10],
			["South", 20],
			["Grand Total", 30],
		]);
		expect(refreshOsWorkbookPivots(result)).toBe(result);
		const changed = structuredClone(workbook);
		changed.sheets[0]!.rows[0]![1] = { input: "15", value: 15 };
		expect(
			refreshOsWorkbookPivots(changed).sheets[1]!.rows.map((row) =>
				row.map((cell) => cell?.value),
			),
		).toEqual([
			["North", 15],
			["South", 20],
			["Grand Total", 35],
		]);
	});
});
